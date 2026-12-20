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
