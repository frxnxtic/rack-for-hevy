import type { Env } from "../env";
import { HevyClient } from "../hevy/client";
import { applyChanges, type ExerciseChange } from "../core/hevyMap";
import { routineShows } from "../core/routineMatch";
import { db } from "../db/dbCall";
import { withRoutineLease, RoutineGoneError } from "../db/lease";
import { HevyApiError } from "../hevy/client";
import { getChangeById, getProgressStates, laterLiveChanges, markChangeUndoneStmt } from "../db/repo";
import { isMaterial, stateStmts } from "./processWorkout";

export type UndoSkip = { position: number; reason: "manual" | "superseded" };
export type UndoResult = { restored: number; skipped: UndoSkip[] };

/** A card that cannot be undone: 404 unknown (or foreign), 409 not in an undoable state or routine gone. */
export class UndoError extends Error {
  constructor(
    public status: 404 | 409,
    public code: "not_found" | "not_undoable" | "routine_gone",
  ) {
    super(code);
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
  const first = await db(getChangeById(env, userId, changeId));
  if (!first) throw new UndoError(404, "not_found");
  try {
    // Held lease -> LeaseBusyError (transient, 503); the card is re-read once we own the routine.
    return await withRoutineLease(env, userId, first.routine_id, () => undoLocked(env, userId, changeId));
  } catch (e) {
    if (e instanceof RoutineGoneError) throw new UndoError(409, "routine_gone");
    throw e;
  }
}

async function undoLocked(env: Env, userId: string, changeId: string): Promise<UndoResult> {
  const card = await db(getChangeById(env, userId, changeId));
  if (!card) throw new UndoError(404, "not_found");
  if (card.applied_at === null || card.undone_at !== null) throw new UndoError(409, "not_undoable");

  const items = JSON.parse(card.items_json) as ExerciseChange[];
  const later = await db(laterLiveChanges(env, userId, card.routine_id, card.created_at));
  const touched = new Set<number>();
  for (const l of later) for (const c of JSON.parse(l.items_json) as ExerciseChange[]) touched.add(c.position);

  const client = new HevyClient(env, userId);
  let routine;
  try {
    routine = await client.getRoutine(card.routine_id);
  } catch (e) {
    if (e instanceof HevyApiError && e.status === 404) throw new UndoError(409, "routine_gone");
    throw e;
  }

  const skipped: UndoSkip[] = [];
  const toPut: ExerciseChange[] = []; // routine still shows `after`: needs the PUT
  const stateOnly: ExerciseChange[] = []; // routine already shows `before` (an earlier undo PUT landed)
  for (const c of items) {
    if (touched.has(c.position)) skipped.push({ position: c.position, reason: "superseded" });
    else if (routineShows(routine, c, "after")) toPut.push(c);
    else if (isMaterial(c) && routineShows(routine, c, "before")) stateOnly.push(c);
    else skipped.push({ position: c.position, reason: "manual" });
  }
  const restore = [...toPut, ...stateOnly];
  if (restore.length === 0) return { restored: 0, skipped };

  const material = toPut.map(reversed).filter(isMaterial);
  if (material.length > 0) await client.putRoutine(routine.id, applyChanges(routine, material));

  const states = await db(getProgressStates(env, userId, card.routine_id));
  await db(
    env.DB.batch([
      ...stateStmts(env, userId, card.routine_id, restore.map(reversed), states),
      markChangeUndoneStmt(env, card.id, Date.now()),
    ]),
  );
  return { restored: restore.length, skipped };
}
