import type {
  HevyExerciseNote,
  HevyRoutine,
  HevyRoutineExercise,
  HevyRoutineSet,
  HevyWorkout,
  PutRoutineBody,
} from "../hevy/types";
import type { EquipmentSpec } from "./equipment";
import { DEFAULT_RULE, type ExercisePlan, type PerformedSet, type ProgressState, type Reason, type RepRange, type SetTarget } from "./progression";
import { gramsToKg, kgToGrams, sameWeight, type Grams } from "./weight";

export const RACK_PREFIX = "Rack · ";

export type ExerciseChange = {
  /** Index of the exercise in routine.exercises. */
  position: number;
  templateId: string;
  title: string;
  reason: Reason;
  before: { weightGrams: Grams; range: RepRange; rackNote: string | null };
  after: { weightGrams: Grams; range: RepRange; rackNote: string | null };
  /** Per working set target reps after the change. */
  targets: number[];
  stateBefore: ProgressState;
  stateAfter: ProgressState;
  /** A weight logged in this workout that the gym could not make; merged into the CURRENT equipment spec when the card is written. */
  learned?: { equipmentId: string; grams: Grams };
};

const isWorking = (type: string): boolean => type === "normal" || type === "failure";

/** Weight of most sets; ties go to the heavier. */
function majorityWeight(weights: Grams[]): Grams {
  const counts = new Map<Grams, number>();
  for (const w of weights) counts.set(w, (counts.get(w) ?? 0) + 1);
  let best = weights[0];
  let bestCount = 0;
  for (const [w, c] of counts) {
    if (c > bestCount || (c === bestCount && w > best)) {
      best = w;
      bestCount = c;
    }
  }
  return best;
}

/** Plan from a routine exercise; null without working sets that carry a weight and a rep_range. */
export function planFromRoutineExercise(
  ex: HevyRoutineExercise,
  base: RepRange | null,
  equipment: EquipmentSpec,
): ExercisePlan | null {
  const working = ex.sets.filter((s) => isWorking(s.type));
  if (working.length === 0) return null;
  const weights = working.filter((s) => s.weight_kg !== null).map((s) => kgToGrams(s.weight_kg as number));
  if (weights.length === 0) return null;
  const sets: SetTarget[] = [];
  for (const s of working) {
    const start = s.rep_range?.start;
    const end = s.rep_range?.end;
    if (start == null || end == null) return null;
    const range = { lower: start, upper: end };
    const reps = s.reps ?? range.lower;
    sets.push({ range, target: Math.min(Math.max(reps, range.lower), range.upper) });
  }
  return {
    workingWeight: majorityWeight(weights),
    sets,
    baseRange: base ? { ...base } : { ...sets[0].range },
    equipment,
    rule: { ...DEFAULT_RULE },
  };
}

/**
 * Sets the user performed for the exercise at routine position `position`.
 * The k-th routine occurrence of a template maps to the k-th workout occurrence.
 */
export function performedFor(
  workout: HevyWorkout,
  position: number,
  templateId: string,
  routine: HevyRoutine,
): { sets: PerformedSet[]; allWorkingSetsLogged: boolean } {
  if (routine.exercises[position]?.exercise_template_id !== templateId) {
    return { sets: [], allWorkingSetsLogged: false };
  }
  let k = 0;
  for (let i = 0; i < position && i < routine.exercises.length; i++) {
    if (routine.exercises[i].exercise_template_id === templateId) k++;
  }
  const wex = workout.exercises.filter((e) => e.exercise_template_id === templateId)[k];
  if (!wex) return { sets: [], allWorkingSetsLogged: false };
  // A set without reps is unfinished and does not count as logged.
  const sets: PerformedSet[] = wex.sets
    .filter((s) => s.reps !== null)
    .map((s) => ({
      weight: s.weight_kg === null ? 0 : kgToGrams(s.weight_kg),
      reps: s.reps as number,
      working: isWorking(s.type),
    }));
  const planned = routine.exercises[position]?.sets.filter((s) => isWorking(s.type)).length ?? 0;
  const done = sets.filter((s) => s.working).length;
  return { sets, allWorkingSetsLogged: done >= planned };
}

/** Foreign notes keep their order; any Rack note is replaced by `rackNote` at the end. */
export function mergeNotes(existing: HevyExerciseNote[], rackNote: string | null): { content: string }[] {
  const out = existing.filter((n) => !n.content.startsWith(RACK_PREFIX)).map((n) => ({ content: n.content }));
  if (rackNote !== null && rackNote !== "") out.push({ content: rackNote });
  return out;
}

function putSet(s: HevyRoutineSet, change: ExerciseChange | undefined) {
  // Rewrite only working sets that sat on the old weight / old range; others stay as they were.
  const working = change !== undefined && isWorking(s.type);
  const newWeight = working && s.weight_kg !== null && sameWeight(kgToGrams(s.weight_kg), change.before.weightGrams);
  const newRange =
    working &&
    s.rep_range?.start === change.before.range.lower &&
    s.rep_range?.end === change.before.range.upper;
  return {
    type: s.type,
    weight_kg: newWeight ? gramsToKg(change.after.weightGrams) : s.weight_kg,
    reps: s.reps,
    distance_meters: s.distance_meters,
    duration_seconds: s.duration_seconds,
    custom_metric: s.custom_metric,
    rep_range: newRange ? { start: change.after.range.lower, end: change.after.range.upper } : s.rep_range,
  };
}

/** Existing notes; falls back to the deprecated joined `notes` string when pinned_notes is absent. */
function existingNotes(ex: HevyRoutineExercise): HevyExerciseNote[] {
  if (ex.pinned_notes) return ex.pinned_notes;
  if (ex.notes) return [{ id: "", content: ex.notes, created_at: "" }];
  return [];
}

/** Copies the whole routine into a PUT body, changing only weight, rep_range and the Rack note of changed exercises. */
export function applyChanges(routine: HevyRoutine, changes: ExerciseChange[]): PutRoutineBody {
  const byPosition = new Map(changes.map((c) => [c.position, c]));
  const body: PutRoutineBody = {
    routine: {
      title: routine.title,
      folder_id: routine.folder_id,
      exercises: routine.exercises.map((ex, i) => {
        const change = byPosition.get(i);
        return {
          exercise_template_id: ex.exercise_template_id,
          superset_id: ex.superset_id,
          rest_seconds: ex.rest_seconds,
          pinned_notes: change
            ? mergeNotes(existingNotes(ex), change.after.rackNote)
            : existingNotes(ex).map((n) => ({ content: n.content })),
          sets: ex.sets.map((s) => putSet(s, change)),
        };
      }),
    },
  };
  if ("notes" in routine) body.routine.notes = routine.notes ?? null;
  return body;
}

/** Range given to working sets that have a weight but no rep range (spec: «диапазон по умолчанию 8–12»). */
export const DEFAULT_REP_RANGE = { start: 8, end: 12 };

/**
 * Copy of `routine` where the working sets of `positions` that have a weight but no rep range
 * got DEFAULT_REP_RANGE. Shared by the preview (in memory) and Turn on (the PUT body).
 */
export function withDefaultRangeApplied(routine: HevyRoutine, positions: number[]): { routine: HevyRoutine; touched: boolean } {
  const copy = JSON.parse(JSON.stringify(routine)) as HevyRoutine;
  let touched = false;
  for (const pos of new Set(positions)) {
    const ex = copy.exercises[pos];
    if (!ex || !ex.sets.some((s) => isWorking(s.type) && s.weight_kg !== null)) continue;
    for (const s of ex.sets) {
      if (isWorking(s.type) && (s.rep_range?.start == null || s.rep_range?.end == null)) {
        s.rep_range = { ...DEFAULT_REP_RANGE };
        touched = true;
      }
    }
  }
  return { routine: copy, touched };
}

/** PUT body that only adds the default range (everything else copied); null when nothing to set. */
export function withDefaultRange(routine: HevyRoutine, positions: number[]): PutRoutineBody | null {
  const r = withDefaultRangeApplied(routine, positions);
  return r.touched ? applyChanges(r.routine, []) : null;
}
