import type { Env } from "../env";

/**
 * Guard for INSERTs of per-user rows written after slow Hevy calls: a Disconnect that ran in
 * the meantime deleted the user, and the write must not bring rows of a gone user back.
 * Bind the user id once more as the last parameter.
 */
const USER_EXISTS = "WHERE EXISTS (SELECT 1 FROM users WHERE hevy_user_id = ?)";

export type UserRow = {
  hevy_user_id: string;
  username: string | null;
  weight_unit: string;
  access_enc: string | null;
  refresh_enc: string | null;
  access_expires_at: number | null;
  refresh_lock_until: number | null;
  created_at: number | null;
};

export async function getUser(env: Env, userId: string): Promise<UserRow | null> {
  return env.DB.prepare("SELECT * FROM users WHERE hevy_user_id = ?").bind(userId).first<UserRow>();
}

export async function upsertUser(
  env: Env,
  u: { userId: string; username: string; weightUnit: string; accessEnc: string; refreshEnc: string; accessExpiresAt: number },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO users (hevy_user_id, username, weight_unit, access_enc, refresh_enc, access_expires_at, refresh_lock_until, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(hevy_user_id) DO UPDATE SET
       username = excluded.username, weight_unit = excluded.weight_unit,
       access_enc = excluded.access_enc, refresh_enc = excluded.refresh_enc,
       access_expires_at = excluded.access_expires_at, refresh_lock_until = NULL, refresh_lock_owner = NULL`,
  )
    .bind(u.userId, u.username, u.weightUnit, u.accessEnc, u.refreshEnc, u.accessExpiresAt, Date.now())
    .run();
}

export async function createSession(env: Env, id: string, userId: string, expiresAt: number): Promise<void> {
  await env.DB.prepare("INSERT INTO sessions (id, hevy_user_id, expires_at) VALUES (?, ?, ?)")
    .bind(id, userId, expiresAt)
    .run();
}

/** Removes every row of the user in every table (disconnect / revoked access). */
export async function deleteUser(env: Env, userId: string): Promise<void> {
  const tables = ["changes", "events", "progress_state", "managed_routines", "exercise_equipment", "equipment", "welcome_cache", "sessions", "users"];
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE hevy_user_id = ?`).bind(userId)));
}

// ---- Webhook events (the processing queue) ----

export const MAX_EVENT_ATTEMPTS = 5;

/** Records a delivery once; repeated deliveries of the same workout are ignored. */
export async function insertEvent(env: Env, userId: string, workoutId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO events (workout_id, hevy_user_id, status, attempts, received_at) SELECT ?, ?, 'pending', 0, ? ${USER_EXISTS}`,
  )
    .bind(workoutId, userId, Date.now(), userId)
    .run();
}

/** Atomically moves a pending event to processing; false if someone else has it or it is finished. */
export async function claimEvent(env: Env, userId: string, workoutId: string): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE events SET status = 'processing', claimed_at = ? WHERE hevy_user_id = ? AND workout_id = ? AND status = 'pending'",
  )
    .bind(Date.now(), userId, workoutId)
    .run();
  return res.meta.changes === 1;
}

export function finishEventStmt(env: Env, userId: string, workoutId: string, status: "done" | "skipped" | "failed"): D1PreparedStatement {
  return env.DB.prepare("UPDATE events SET status = ? WHERE hevy_user_id = ? AND workout_id = ?").bind(status, userId, workoutId);
}

export async function finishEvent(env: Env, userId: string, workoutId: string, status: "done" | "skipped" | "failed"): Promise<void> {
  await finishEventStmt(env, userId, workoutId, status).run();
}

/** Back to the queue after a transient failure; gives up (failed) after MAX_EVENT_ATTEMPTS. */
export async function retryEvent(env: Env, userId: string, workoutId: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE events SET attempts = attempts + 1,
       status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END
     WHERE hevy_user_id = ? AND workout_id = ?`,
  )
    .bind(MAX_EVENT_ATTEMPTS, userId, workoutId)
    .run();
}

/** Processing events whose claim is older than `olderThan` (the worker died or hung). */
export async function staleProcessingEvents(
  env: Env,
  olderThan: number,
  limit: number,
): Promise<{ hevy_user_id: string; workout_id: string }[]> {
  const res = await env.DB.prepare(
    `SELECT hevy_user_id, workout_id FROM events
     WHERE status = 'processing' AND (claimed_at IS NULL OR claimed_at < ?) ORDER BY received_at LIMIT ?`,
  )
    .bind(olderThan, limit)
    .all<{ hevy_user_id: string; workout_id: string }>();
  return res.results;
}

/**
 * Puts a stale processing event back to pending (counts as an attempt; failed at the cap).
 * Conditional, so only one reclaimer wins; true if this call moved it to pending.
 */
export async function reclaimEvent(env: Env, userId: string, workoutId: string, olderThan: number): Promise<boolean> {
  // One statement (one subrequest): RETURNING gives the status the update produced.
  const row = await env.DB.prepare(
    `UPDATE events SET attempts = attempts + 1,
       status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END
     WHERE hevy_user_id = ? AND workout_id = ? AND status = 'processing' AND (claimed_at IS NULL OR claimed_at < ?)
     RETURNING status`,
  )
    .bind(MAX_EVENT_ATTEMPTS, userId, workoutId, olderThan)
    .first<{ status: string }>();
  return row?.status === "pending";
}

export async function pendingEvents(env: Env, limit: number): Promise<{ hevy_user_id: string; workout_id: string }[]> {
  const res = await env.DB.prepare(
    "SELECT hevy_user_id, workout_id FROM events WHERE status = 'pending' AND attempts < ? ORDER BY received_at LIMIT ?",
  )
    .bind(MAX_EVENT_ATTEMPTS, limit)
    .all<{ hevy_user_id: string; workout_id: string }>();
  return res.results;
}

// ---- Managed routines, equipment, progression state ----

export type ManagedRoutineRow = { routine_id: string; enabled: number; last_workout_start: string | null };

export async function getManagedRoutine(env: Env, userId: string, routineId: string): Promise<ManagedRoutineRow | null> {
  return env.DB.prepare("SELECT routine_id, enabled, last_workout_start FROM managed_routines WHERE hevy_user_id = ? AND routine_id = ?")
    .bind(userId, routineId)
    .first<ManagedRoutineRow>();
}

/** exercise_template_id -> raw equipment spec_json, for every mapped exercise of the user. */
function equipmentByTemplateStmt(env: Env, userId: string): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT ee.exercise_template_id AS template_id, e.spec_json AS spec_json, e.id AS equipment_id
     FROM exercise_equipment ee JOIN equipment e ON e.id = ee.equipment_id AND e.hevy_user_id = ee.hevy_user_id
     WHERE ee.hevy_user_id = ?`,
  ).bind(userId);
}

/** Progress state of several routines in one query: routine_id -> position -> row. */
export async function getProgressStatesFor(env: Env, userId: string, routineIds: string[]): Promise<Map<string, Map<number, ProgressStateRow>>> {
  const out = new Map<string, Map<number, ProgressStateRow>>(routineIds.map((id) => [id, new Map()]));
  for (const ids of idChunks(routineIds)) {
    const res = await env.DB.prepare(
      `SELECT routine_id, position, exercise_template_id, base_lower, base_upper, miss_streak, range_extended
       FROM progress_state WHERE hevy_user_id = ? AND routine_id IN (${ids.map(() => "?").join(",")})`,
    )
      .bind(userId, ...ids)
      .all<ProgressStateRow & { routine_id: string }>();
    for (const { routine_id, ...row } of res.results) out.get(routine_id)?.set(row.position, row);
  }
  return out;
}

/** The newest card of each of `workoutIds`, in one query: workout_id -> card. */
export async function getChangesForWorkouts(env: Env, userId: string, workoutIds: string[]): Promise<Map<string, ChangeRow>> {
  const out = new Map<string, ChangeRow>();
  for (const ids of idChunks(workoutIds)) {
    const res = await env.DB.prepare(
      `SELECT id, routine_id, workout_id, items_json, applied_at FROM changes
       WHERE hevy_user_id = ? AND workout_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at ASC`,
    )
      .bind(userId, ...ids)
      .all<ChangeRow>();
    for (const r of res.results) out.set(r.workout_id, r); // ascending: the newest wins
  }
  return out;
}

/** D1 allows 100 bound parameters per query: one is the user id. One query per chunk. */
function idChunks(ids: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += 90) out.push(ids.slice(i, i + 90));
  return out;
}

/** The user's unit and exercise_template_id -> spec_json, in one batch (one subrequest). */
export async function loadComputeInputs(env: Env, userId: string): Promise<{ unit: "kg" | "lbs"; equipment: Map<string, string>; equipmentIds: Map<string, string> }> {
  const [u, eq] = await env.DB.batch<{ weight_unit?: string; template_id?: string; spec_json?: string; equipment_id?: string }>([
    env.DB.prepare("SELECT weight_unit FROM users WHERE hevy_user_id = ?").bind(userId),
    equipmentByTemplateStmt(env, userId),
  ]);
  return {
    unit: u.results[0]?.weight_unit === "lbs" ? "lbs" : "kg",
    equipment: new Map(eq.results.map((r) => [r.template_id!, r.spec_json!])),
    equipmentIds: new Map(eq.results.map((r) => [r.template_id!, r.equipment_id!])),
  };
}

/** Writes a spec learned from a logged workout. Guarded like every write: nothing for a removed user. */
export function learnEquipmentSpecStmt(env: Env, userId: string, equipmentId: string, specJson: string): D1PreparedStatement {
  return env.DB.prepare(`UPDATE equipment SET spec_json = ? WHERE hevy_user_id = ? AND id = ? AND EXISTS (SELECT 1 FROM users WHERE hevy_user_id = ?)`).bind(
    specJson,
    userId,
    equipmentId,
    userId,
  );
}

export type ProgressStateRow = {
  position: number;
  exercise_template_id: string;
  base_lower: number;
  base_upper: number;
  miss_streak: number;
  range_extended: number;
};

export async function getProgressStates(env: Env, userId: string, routineId: string): Promise<Map<number, ProgressStateRow>> {
  const res = await env.DB.prepare(
    `SELECT position, exercise_template_id, base_lower, base_upper, miss_streak, range_extended
     FROM progress_state WHERE hevy_user_id = ? AND routine_id = ?`,
  )
    .bind(userId, routineId)
    .all<ProgressStateRow>();
  return new Map(res.results.map((r) => [r.position, r]));
}

export function upsertProgressStateStmt(env: Env, userId: string, routineId: string, s: ProgressStateRow): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO progress_state (hevy_user_id, routine_id, position, exercise_template_id, base_lower, base_upper, miss_streak, range_extended)
     SELECT ?, ?, ?, ?, ?, ?, ?, ? ${USER_EXISTS}
     ON CONFLICT(hevy_user_id, routine_id, position) DO UPDATE SET
       exercise_template_id = excluded.exercise_template_id, base_lower = excluded.base_lower, base_upper = excluded.base_upper,
       miss_streak = excluded.miss_streak, range_extended = excluded.range_extended`,
  ).bind(userId, routineId, s.position, s.exercise_template_id, s.base_lower, s.base_upper, s.miss_streak, s.range_extended, userId);
}

export function insertChangeStmt(
  env: Env,
  c: { id: string; userId: string; routineId: string; workoutId: string; createdAt: number; itemsJson: string; appliedAt: number | null },
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO changes (id, hevy_user_id, routine_id, workout_id, created_at, items_json, undone_at, applied_at)
     SELECT ?, ?, ?, ?, ?, ?, NULL, ? ${USER_EXISTS}`,
  ).bind(c.id, c.userId, c.routineId, c.workoutId, c.createdAt, c.itemsJson, c.appliedAt, c.userId);
}

export type ChangeRow = { id: string; routine_id: string; workout_id: string; items_json: string; applied_at: number | null };

/** The change card of a workout, if one was written (possibly before its PUT was confirmed). */
export async function getChangeForWorkout(env: Env, userId: string, workoutId: string): Promise<ChangeRow | null> {
  return env.DB.prepare(
    `SELECT id, routine_id, workout_id, items_json, applied_at FROM changes
     WHERE hevy_user_id = ? AND workout_id = ? ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(userId, workoutId)
    .first<ChangeRow>();
}

export function markChangeAppliedStmt(env: Env, id: string, at: number): D1PreparedStatement {
  return env.DB.prepare("UPDATE changes SET applied_at = ? WHERE id = ?").bind(at, id);
}

/**
 * Atomically moves last_workout_start forward to `start` unless a newer workout already
 * holds it. `<=` keeps retries of the same workout working. False = this workout is stale.
 */
export async function advanceLastWorkoutStart(env: Env, userId: string, routineId: string, start: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE managed_routines SET last_workout_start = ?
     WHERE hevy_user_id = ? AND routine_id = ? AND (last_workout_start IS NULL OR last_workout_start <= ?)`,
  )
    .bind(start, userId, routineId, start)
    .run();
  return res.meta.changes === 1;
}

// ---- Sessions and undo ----

/** The user a live session cookie belongs to, or null (unknown or expired). */
export async function getSessionUser(env: Env, sessionId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT hevy_user_id FROM sessions WHERE id = ? AND expires_at > ?")
    .bind(sessionId, Date.now())
    .first<{ hevy_user_id: string }>();
  return row?.hevy_user_id ?? null;
}

export type ChangeCardRow = ChangeRow & { created_at: number; undone_at: number | null };

export async function getChangeById(env: Env, userId: string, id: string): Promise<ChangeCardRow | null> {
  return env.DB.prepare(
    `SELECT id, routine_id, workout_id, items_json, applied_at, created_at, undone_at FROM changes
     WHERE hevy_user_id = ? AND id = ?`,
  )
    .bind(userId, id)
    .first<ChangeCardRow>();
}

/** Applied, not undone cards of the routine created after `createdAt`. */
export async function laterLiveChanges(env: Env, userId: string, routineId: string, createdAt: number): Promise<{ items_json: string }[]> {
  const res = await env.DB.prepare(
    `SELECT items_json FROM changes
     WHERE hevy_user_id = ? AND routine_id = ? AND created_at > ? AND applied_at IS NOT NULL AND undone_at IS NULL`,
  )
    .bind(userId, routineId, createdAt)
    .all<{ items_json: string }>();
  return res.results;
}

/** Marks a card undone; only the first caller wins (undone_at IS NULL guard). */
export function markChangeUndoneStmt(env: Env, id: string, at: number): D1PreparedStatement {
  return env.DB.prepare("UPDATE changes SET undone_at = ? WHERE id = ? AND undone_at IS NULL").bind(at, id);
}

// ---- Task 9: gym, routines, feed ----

export type EquipmentRow = { id: string; name: string; spec_json: string };
export type MappingRow = { exercise_template_id: string; equipment_id: string; title: string | null };

export async function countEquipment(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM equipment WHERE hevy_user_id = ?").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}

export async function listEquipment(env: Env, userId: string): Promise<{ equipment: EquipmentRow[]; mappings: MappingRow[] }> {
  const [eq, map] = await env.DB.batch<EquipmentRow & MappingRow>([
    env.DB.prepare("SELECT id, name, spec_json FROM equipment WHERE hevy_user_id = ? ORDER BY rowid").bind(userId),
    env.DB.prepare("SELECT exercise_template_id, equipment_id, title FROM exercise_equipment WHERE hevy_user_id = ? ORDER BY rowid").bind(userId),
  ]);
  return { equipment: eq.results as unknown as EquipmentRow[], mappings: map.results as unknown as MappingRow[] };
}

export type WelcomeSnapshot = {
  unit: "kg" | "lbs";
  equipment: EquipmentRow[];
  mappings: MappingRow[];
  cache: Map<string, CacheRow>;
  managed: { routine_id: string; enabled: number }[];
};

/** Everything the welcome screen reads from D1, in one batch (one subrequest). */
export async function welcomeSnapshot(env: Env, userId: string): Promise<WelcomeSnapshot> {
  const [u, eq, map, cache, managed] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT weight_unit FROM users WHERE hevy_user_id = ?").bind(userId),
    env.DB.prepare("SELECT id, name, spec_json FROM equipment WHERE hevy_user_id = ? ORDER BY rowid").bind(userId),
    env.DB.prepare("SELECT exercise_template_id, equipment_id, title FROM exercise_equipment WHERE hevy_user_id = ? ORDER BY rowid").bind(userId),
    env.DB.prepare("SELECT template_id, title, equipment, weights_json FROM welcome_cache WHERE hevy_user_id = ?").bind(userId),
    env.DB.prepare("SELECT routine_id, enabled FROM managed_routines WHERE hevy_user_id = ?").bind(userId),
  ]);
  return {
    unit: u.results[0]?.weight_unit === "lbs" ? "lbs" : "kg",
    equipment: eq.results as unknown as EquipmentRow[],
    mappings: map.results as unknown as MappingRow[],
    cache: new Map((cache.results as unknown as CacheRow[]).map((x) => [x.template_id, x])),
    managed: managed.results as unknown as { routine_id: string; enabled: number }[],
  };
}

/** True once the user has any managed_routines row (they went through Turn on or Settings before). */
export async function hasManagedRoutines(env: Env, userId: string): Promise<boolean> {
  return (await env.DB.prepare("SELECT 1 AS x FROM managed_routines WHERE hevy_user_id = ? LIMIT 1").bind(userId).first()) !== null;
}

export async function getEquipmentRow(env: Env, userId: string, id: string): Promise<EquipmentRow | null> {
  return env.DB.prepare("SELECT id, name, spec_json FROM equipment WHERE hevy_user_id = ? AND id = ?").bind(userId, id).first<EquipmentRow>();
}

export function insertEquipmentStmt(env: Env, userId: string, id: string, name: string, specJson: string, ignore = false): D1PreparedStatement {
  return env.DB.prepare(`INSERT ${ignore ? "OR IGNORE " : ""}INTO equipment (id, hevy_user_id, name, spec_json) SELECT ?, ?, ?, ? ${USER_EXISTS}`).bind(
    id,
    userId,
    name,
    specJson,
    userId,
  );
}

export function upsertMappingStmt(env: Env, userId: string, templateId: string, equipmentId: string, title: string | null, ignore = false): D1PreparedStatement {
  return env.DB.prepare(
    ignore
      ? `INSERT OR IGNORE INTO exercise_equipment (hevy_user_id, exercise_template_id, equipment_id, title) SELECT ?, ?, ?, ? ${USER_EXISTS}`
      : `INSERT INTO exercise_equipment (hevy_user_id, exercise_template_id, equipment_id, title) SELECT ?, ?, ?, ? ${USER_EXISTS}
         ON CONFLICT(hevy_user_id, exercise_template_id) DO UPDATE SET
           equipment_id = excluded.equipment_id, title = COALESCE(excluded.title, exercise_equipment.title)`,
  ).bind(userId, templateId, equipmentId, title, userId);
}

export async function updateEquipment(env: Env, userId: string, id: string, name: string, specJson: string): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE equipment SET name = ?, spec_json = ? WHERE hevy_user_id = ? AND id = ?").bind(name, specJson, userId, id).run();
  return r.meta.changes === 1;
}

/** Deletes the equipment and every mapping to it. False if it is not the user's. */
export async function deleteEquipment(env: Env, userId: string, id: string): Promise<boolean> {
  const [, del] = await env.DB.batch([
    env.DB.prepare("DELETE FROM exercise_equipment WHERE hevy_user_id = ? AND equipment_id = ?").bind(userId, id),
    env.DB.prepare("DELETE FROM equipment WHERE hevy_user_id = ? AND id = ?").bind(userId, id),
  ]);
  return del.meta.changes === 1;
}

export type ManagedListRow = { routine_id: string; enabled: number; title: string | null };

export async function listManagedRoutines(env: Env, userId: string): Promise<ManagedListRow[]> {
  const r = await env.DB.prepare("SELECT routine_id, enabled, title FROM managed_routines WHERE hevy_user_id = ?").bind(userId).all<ManagedListRow>();
  return r.results;
}

/** Creates or flips a routine row. Never touches last_workout_start or the lease columns. */
export function setManagedStmt(env: Env, userId: string, routineId: string, enabled: boolean, title: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO managed_routines (hevy_user_id, routine_id, enabled, last_workout_start, title) SELECT ?, ?, ?, NULL, ? ${USER_EXISTS}
     ON CONFLICT(hevy_user_id, routine_id) DO UPDATE SET enabled = excluded.enabled, title = excluded.title`,
  ).bind(userId, routineId, enabled ? 1 : 0, title, userId);
}

/** Disables every managed routine not in `keep`. */
export function disableOthersStmt(env: Env, userId: string, keep: string[]): D1PreparedStatement {
  const marks = keep.map(() => "?").join(",");
  return env.DB.prepare(
    `UPDATE managed_routines SET enabled = 0 WHERE hevy_user_id = ? ${keep.length ? `AND routine_id NOT IN (${marks})` : ""}`,
  ).bind(userId, ...keep);
}

export type FeedRow = { id: string; routine_id: string; workout_id: string; created_at: number; items_json: string; undone_at: number | null };

/** Applied cards, newest first; `after` = the last row of the previous page. */
export async function feedPage(env: Env, userId: string, after: { createdAt: number; id: string } | null, limit: number): Promise<FeedRow[]> {
  const base = `SELECT id, routine_id, workout_id, created_at, items_json, undone_at FROM changes WHERE hevy_user_id = ? AND applied_at IS NOT NULL`;
  const order = ` ORDER BY created_at DESC, id DESC LIMIT ?`;
  const st = after
    ? env.DB.prepare(`${base} AND (created_at < ? OR (created_at = ? AND id < ?))${order}`).bind(userId, after.createdAt, after.createdAt, after.id, limit)
    : env.DB.prepare(base + order).bind(userId, limit);
  return (await st.all<FeedRow>()).results;
}

/** Applied, not undone cards of a routine created at or after `since` (to find superseding cards). */
export async function liveChangesSince(env: Env, userId: string, routineId: string, since: number): Promise<{ created_at: number; items_json: string }[]> {
  const r = await env.DB.prepare(
    `SELECT created_at, items_json FROM changes
     WHERE hevy_user_id = ? AND routine_id = ? AND created_at >= ? AND applied_at IS NOT NULL AND undone_at IS NULL`,
  ).bind(userId, routineId, since).all<{ created_at: number; items_json: string }>();
  return r.results;
}

// ---- Welcome cache (resumable first read) ----

export type CacheRow = { template_id: string; title: string | null; equipment: string | null; weights_json: string };

export async function getWelcomeCache(env: Env, userId: string): Promise<Map<string, CacheRow>> {
  const r = await env.DB.prepare("SELECT template_id, title, equipment, weights_json FROM welcome_cache WHERE hevy_user_id = ?").bind(userId).all<CacheRow>();
  return new Map(r.results.map((x) => [x.template_id, x]));
}

export function putWelcomeCacheStmt(env: Env, userId: string, row: CacheRow): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR REPLACE INTO welcome_cache (hevy_user_id, template_id, title, equipment, weights_json, fetched_at) SELECT ?, ?, ?, ?, ?, ? ${USER_EXISTS}`,
  ).bind(userId, row.template_id, row.title, row.equipment, row.weights_json, Date.now(), userId);
}

export function deleteWelcomeCacheStmt(env: Env, userId: string, templateId: string): D1PreparedStatement {
  return env.DB.prepare("DELETE FROM welcome_cache WHERE hevy_user_id = ? AND template_id = ?").bind(userId, templateId);
}
