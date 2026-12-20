import type { Env } from "../env";
import { randomToken } from "../auth/crypto";
import { reserveEnv } from "../budget";
import { db } from "./dbCall";

export const ROUTINE_LEASE_MS = 120_000;

/** Another job (webhook processing or undo) holds the routine: transient, try again. */
export class LeaseBusyError extends Error {
  constructor() {
    super("Routine is busy");
    this.name = "LeaseBusyError";
  }
}

/** The routine has no managed_routines row (turned off or deleted). */
export class RoutineGoneError extends Error {
  constructor() {
    super("Routine is not managed");
    this.name = "RoutineGoneError";
  }
}

/**
 * Runs `fn` while holding the routine's lease (conditional UPDATE, 120 s). The lease is
 * released only if still owned by this call; if the release fails it simply expires.
 */
export async function withRoutineLease<T>(env: Env, userId: string, routineId: string, fn: () => Promise<T>): Promise<T> {
  const owner = randomToken(16);
  const now = Date.now();
  const res = await db(
    env.DB.prepare(
      `UPDATE managed_routines SET busy_until = ?, busy_owner = ?
       WHERE hevy_user_id = ? AND routine_id = ? AND (busy_until IS NULL OR busy_until < ?)`,
    )
      .bind(now + ROUTINE_LEASE_MS, owner, userId, routineId, now)
      .run(),
  );
  if (res.meta.changes !== 1) {
    const row = await db(
      env.DB.prepare("SELECT 1 AS x FROM managed_routines WHERE hevy_user_id = ? AND routine_id = ?").bind(userId, routineId).first(),
    );
    throw row ? new LeaseBusyError() : new RoutineGoneError();
  }
  try {
    return await fn();
  } finally {
    try {
      await reserveEnv(env).DB.prepare(
        "UPDATE managed_routines SET busy_until = NULL, busy_owner = NULL WHERE hevy_user_id = ? AND routine_id = ? AND busy_owner = ?",
      )
        .bind(userId, routineId, owner)
        .run();
    } catch {
      // The lease expires on its own.
    }
  }
}
