import type { Env } from "../env";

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
  const tables = ["changes", "events", "progress_state", "managed_routines", "exercise_equipment", "equipment", "sessions", "users"];
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE hevy_user_id = ?`).bind(userId)));
}

// ---- Webhook events (the processing queue) ----

export const MAX_EVENT_ATTEMPTS = 5;

/** Records a delivery once; repeated deliveries of the same workout are ignored. */
export async function insertEvent(env: Env, userId: string, workoutId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO events (workout_id, hevy_user_id, status, attempts, received_at) VALUES (?, ?, 'pending', 0, ?)",
  )
    .bind(workoutId, userId, Date.now())
    .run();
}

/** Atomically moves a pending event to processing; false if someone else has it or it is finished. */
export async function claimEvent(env: Env, userId: string, workoutId: string): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE events SET status = 'processing' WHERE hevy_user_id = ? AND workout_id = ? AND status = 'pending'",
  )
    .bind(userId, workoutId)
    .run();
  return res.meta.changes === 1;
}

export async function finishEvent(env: Env, userId: string, workoutId: string, status: "done" | "skipped" | "failed"): Promise<void> {
  await env.DB.prepare("UPDATE events SET status = ? WHERE hevy_user_id = ? AND workout_id = ?")
    .bind(status, userId, workoutId)
    .run();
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
export async function getEquipmentByTemplate(env: Env, userId: string): Promise<Map<string, string>> {
  const res = await env.DB.prepare(
    `SELECT ee.exercise_template_id AS template_id, e.spec_json AS spec_json
     FROM exercise_equipment ee JOIN equipment e ON e.id = ee.equipment_id AND e.hevy_user_id = ee.hevy_user_id
     WHERE ee.hevy_user_id = ?`,
  )
    .bind(userId)
    .all<{ template_id: string; spec_json: string }>();
  return new Map(res.results.map((r) => [r.template_id, r.spec_json]));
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
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(hevy_user_id, routine_id, position) DO UPDATE SET
       exercise_template_id = excluded.exercise_template_id, base_lower = excluded.base_lower, base_upper = excluded.base_upper,
       miss_streak = excluded.miss_streak, range_extended = excluded.range_extended`,
  ).bind(userId, routineId, s.position, s.exercise_template_id, s.base_lower, s.base_upper, s.miss_streak, s.range_extended);
}

export function insertChangeStmt(
  env: Env,
  c: { id: string; userId: string; routineId: string; workoutId: string; createdAt: number; itemsJson: string },
): D1PreparedStatement {
  return env.DB.prepare(
    "INSERT INTO changes (id, hevy_user_id, routine_id, workout_id, created_at, items_json, undone_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
  ).bind(c.id, c.userId, c.routineId, c.workoutId, c.createdAt, c.itemsJson);
}

export function setLastWorkoutStartStmt(env: Env, userId: string, routineId: string, start: string): D1PreparedStatement {
  return env.DB.prepare("UPDATE managed_routines SET last_workout_start = ? WHERE hevy_user_id = ? AND routine_id = ?").bind(
    start,
    userId,
    routineId,
  );
}
