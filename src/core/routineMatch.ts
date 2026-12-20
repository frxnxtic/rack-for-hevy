import type { HevyRoutine, HevyRoutineExercise } from "../hevy/types";
import type { EquipmentSpec } from "./equipment";
import { planFromRoutineExercise, RACK_PREFIX, type ExerciseChange } from "./hevyMap";
import { sameWeight } from "./weight";

const NO_EQUIPMENT: EquipmentSpec = { kind: { type: "fixed", weights: [] } };

/** The Rack note of a routine exercise, if it has one. */
export function currentRackNote(ex: HevyRoutineExercise): string | null {
  const notes = ex.pinned_notes ? ex.pinned_notes.map((n) => n.content) : ex.notes ? [ex.notes] : [];
  return notes.find((n) => n.startsWith(RACK_PREFIX)) ?? null;
}

const trimmed = (n: string | null): string | null => (n === null ? null : n.trim());

/**
 * Does the routine exercise at `c.position` show the given side of the change?
 * Weight is compared within ±1 g, the Rack note as trimmed text. Shared by the webhook
 * resume and by undo, so both agree on what "the routine shows X" means.
 */
export function routineShows(routine: HevyRoutine, c: ExerciseChange, side: "before" | "after"): boolean {
  const ex = routine.exercises[c.position];
  if (!ex || ex.exercise_template_id !== c.templateId) return false;
  const plan = planFromRoutineExercise(ex, null, NO_EQUIPMENT);
  if (!plan) return false;
  const want = c[side];
  const range = plan.sets[0].range;
  return (
    sameWeight(plan.workingWeight, want.weightGrams) &&
    range.lower === want.range.lower &&
    range.upper === want.range.upper &&
    trimmed(currentRackNote(ex)) === trimmed(want.rackNote)
  );
}
