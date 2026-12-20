import type { Env } from "../env";
import { HevyClient } from "../hevy/client";
import { applyChanges, type ExerciseChange } from "../core/hevyMap";
import { routineShows } from "../core/routineMatch";
import { getChangeById, getProgressStates, laterLiveChanges, markChangeUndoneStmt } from "../db/repo";
import { isMaterial, stateStmts } from "./processWorkout";

export type UndoSkip = { position: number; reason: "manual" | "superseded" };
export type UndoResult = { restored: number; skipped: UndoSkip[] };

/** A card that cannot be undone: 404 unknown (or foreign), 409 not in an undoable state. */
export class UndoError extends Error {
  constructor(public status: 404 | 409) {
    super(status === 404 ? "Change not found" : "Change cannot be undone");
    this.name = "UndoError";
  }
}

/** The change with before/after swapped: applying it moves the routine from `after` back to `before`. */
function reversed(c: ExerciseChange): ExerciseChange {
  return { ...c, before: c.after, after: c.before, stateBefore: c.stateAfter, stateAfter: c.stateBefore };
}

/**
 * Undoes one change card. A position is restored only if no later live card touched it
 * (else `superseded`) and the routine still shows exactly the card's `after` (else
 * `manual`, a hand edit wins). One PUT, then one batch: progress state + undone_at.
 * If nothing is restorable nothing is written and the card stays undoable.
 */
export async function undoChange(env: Env, userId: string, changeId: string): Promise<UndoResult> {
  const card = await getChangeById(env, userId, changeId);
  if (!card) throw new UndoError(404);
  if (card.applied_at === null || card.undone_at !== null) throw new UndoError(409);

  const items = JSON.parse(card.items_json) as ExerciseChange[];
  const later = await laterLiveChanges(env, userId, card.routine_id, card.created_at);
  const touched = new Set<number>();
  for (const l of later) for (const c of JSON.parse(l.items_json) as ExerciseChange[]) touched.add(c.position);

  const client = new HevyClient(env, userId);
  const routine = await client.getRoutine(card.routine_id);

  const skipped: UndoSkip[] = [];
  const restore: ExerciseChange[] = [];
  for (const c of items) {
    if (touched.has(c.position)) skipped.push({ position: c.position, reason: "superseded" });
    else if (!routineShows(routine, c, "after")) skipped.push({ position: c.position, reason: "manual" });
    else restore.push(c);
  }
  if (restore.length === 0) return { restored: 0, skipped };

  const back = restore.map(reversed);
  const material = back.filter(isMaterial);
  if (material.length > 0) await client.putRoutine(routine.id, applyChanges(routine, material));

  const states = await getProgressStates(env, userId, card.routine_id);
  await env.DB.batch([
    ...stateStmts(env, userId, card.routine_id, back, states),
    markChangeUndoneStmt(env, card.id, Date.now()),
  ]);
  return { restored: restore.length, skipped };
}
