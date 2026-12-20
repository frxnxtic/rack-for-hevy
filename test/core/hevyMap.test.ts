import { describe, expect, it } from "vitest";
import routineFixture from "../fixtures/routine-pull.json";
import workoutFixture from "../fixtures/workout-pull.json";
import type { HevyRoutine, HevyWorkout } from "../../src/hevy/types";
import {
  applyChanges,
  mergeNotes,
  performedFor,
  planFromRoutineExercise,
  type ExerciseChange,
} from "../../src/core/hevyMap";
import { formatWeight, kgToGrams, lbToGrams } from "../../src/core/weight";
import type { EquipmentSpec } from "../../src/core/equipment";

const routine = routineFixture as unknown as HevyRoutine;
const workout = workoutFixture as unknown as HevyWorkout;
const clone = <T>(v: T): T => structuredClone(v);
const stack: EquipmentSpec = { kind: { type: "machineStack", weights: [45, 52, 59, 60, 66].map(kgToGrams) } };

function change(position: number, over: Partial<ExerciseChange> & { afterWeight?: number } = {}): ExerciseChange {
  const ex = routine.exercises[position];
  return {
    position,
    templateId: ex.exercise_template_id,
    title: ex.title,
    reason: { kind: "increaseWeight", from: kgToGrams(60), to: kgToGrams(66) },
    before: { weightGrams: kgToGrams(ex.sets.find((x) => x.type === "normal")!.weight_kg as number), range: { lower: 8, upper: 12 }, rackNote: null },
    after: { weightGrams: over.afterWeight ?? kgToGrams(66), range: { lower: 8, upper: 12 }, rackNote: "Rack · 66 kg next: 3×12 closed at 60 kg." },
    targets: [8, 8, 8],
    stateBefore: { missStreak: 0, rangeExtended: false },
    stateAfter: { missStreak: 0, rangeExtended: false },
    ...over,
  };
}

describe("applyChanges", () => {
  it("with no changes reproduces the routine in PUT shape", () => {
    const body = applyChanges(routine, []);
    expect(body.routine.title).toBe("Pull Day");
    expect(body.routine.folder_id).toBe(7);
    expect(body.routine.notes).toBe("Keep it strict");
    expect(body.routine.exercises).toHaveLength(5);
    const row = body.routine.exercises[1];
    expect(row).toEqual({
      exercise_template_id: "TPL-ROW",
      superset_id: null,
      rest_seconds: 90,
      pinned_notes: [{ content: "Pause at the chest" }, { content: "Rack · Targets 10/10/10 at 60 kg." }],
      sets: routine.exercises[1].sets.map(({ index: _i, ...s }) => s),
    });
    expect(body.routine.exercises[2].superset_id).toBe(0);
    expect(body.routine.exercises[2].rest_seconds).toBeNull();
    expect(body.routine.exercises.every((e) => !("notes" in e))).toBe(true);
    expect("notes" in body.routine.exercises[0]).toBe(false);
  });

  it("changes only the targeted position, not another with the same template", () => {
    const body = applyChanges(routine, [change(4, { afterWeight: kgToGrams(52) })]);
    const first = body.routine.exercises[1];
    const second = body.routine.exercises[4];
    expect(first.sets.map((s) => s.weight_kg)).toEqual([20, 60, 60, 60]);
    expect(first.pinned_notes).toHaveLength(2);
    expect(second.sets.map((s) => s.weight_kg)).toEqual([52, 52]);
    expect(second.sets[0].rep_range).toEqual({ start: 8, end: 12 });
    expect(second.pinned_notes).toEqual([{ content: "Rack · 66 kg next: 3×12 closed at 60 kg." }]);
  });

  it("leaves warm-up and dropset weights alone", () => {
    const body = applyChanges(routine, [change(1), change(3)]);
    expect(body.routine.exercises[1].sets.map((s) => s.weight_kg)).toEqual([20, 66, 66, 66]);
    expect(body.routine.exercises[1].sets[0].rep_range).toBeNull();
    expect(body.routine.exercises[3].sets.map((s) => s.weight_kg)).toEqual([66, 10]);
  });

  it("omits routine notes when the source has none, keeps them when present", () => {
    const r = clone(routine);
    delete r.notes;
    expect("notes" in applyChanges(r, []).routine).toBe(false);
    expect(applyChanges(routine, []).routine.notes).toBe("Keep it strict");
  });

  it("rewrites only working sets on the old weight (top set + back-offs)", () => {
    const r = clone(routine);
    r.exercises[0].sets[0].weight_kg = 60;
    const c = change(0, { afterWeight: kgToGrams(59) });
    c.before.weightGrams = kgToGrams(52);
    const body = applyChanges(r, [c]);
    expect(body.routine.exercises[0].sets.map((s) => s.weight_kg)).toEqual([60, 59, 59]);
  });

  it("rewrites rep_range only on sets matching the old range", () => {
    const r = clone(routine);
    r.exercises[0].sets[2].rep_range = { start: 5, end: 6 };
    const c = change(0);
    c.before.weightGrams = kgToGrams(52);
    const body = applyChanges(r, [c]);
    expect(body.routine.exercises[0].sets.map((s) => s.rep_range)).toEqual([
      { start: 8, end: 12 },
      { start: 8, end: 12 },
      { start: 5, end: 6 },
    ]);
  });

  it("falls back to the deprecated notes string when pinned_notes is missing", () => {
    const r = clone(routine) as unknown as { exercises: Record<string, unknown>[] };
    delete r.exercises[0].pinned_notes;
    r.exercises[0].notes = "Old style note";
    const asRoutine = r as unknown as HevyRoutine;
    expect(applyChanges(asRoutine, []).routine.exercises[0].pinned_notes).toEqual([{ content: "Old style note" }]);
    const merged = applyChanges(asRoutine, [change(0)]).routine.exercises[0].pinned_notes;
    expect(merged).toEqual([{ content: "Old style note" }, { content: "Rack · 66 kg next: 3×12 closed at 60 kg." }]);
    delete r.exercises[0].notes;
    expect(applyChanges(asRoutine, []).routine.exercises[0].pinned_notes).toEqual([]);
  });

  it("does not mutate the input routine", () => {
    const copy = clone(routine);
    applyChanges(routine, [change(1)]);
    expect(routine).toEqual(copy);
  });

  it("keeps lb weights exactly on grid after the kg round-trip", () => {
    const g = lbToGrams(45);
    const body = applyChanges(routine, [change(0, { afterWeight: g })]);
    const sent = body.routine.exercises[0].sets[0].weight_kg as number;
    expect(kgToGrams(sent)).toBe(g);
    expect(formatWeight(kgToGrams(sent), "lbs")).toBe("45 lb");
  });
});

describe("mergeNotes", () => {
  const notes = routine.exercises[1].pinned_notes;
  it("keeps foreign notes in place and replaces the old Rack note", () => {
    expect(mergeNotes(notes, "Rack · new")).toEqual([{ content: "Pause at the chest" }, { content: "Rack · new" }]);
  });
  it("drops the Rack note when null", () => {
    expect(mergeNotes(notes, null)).toEqual([{ content: "Pause at the chest" }]);
  });
  it("treats an empty rack note like null", () => {
    expect(mergeNotes(notes, "")).toEqual([{ content: "Pause at the chest" }]);
  });
  it("keeps order when the Rack note was first", () => {
    const n = [{ id: "a", content: "Rack · old", created_at: "" }, { id: "b", content: "mine", created_at: "" }, { id: "c", content: "also", created_at: "" }];
    expect(mergeNotes(n, "Rack · x")).toEqual([{ content: "mine" }, { content: "also" }, { content: "Rack · x" }]);
  });
});

describe("planFromRoutineExercise", () => {
  it("uses the majority weight of working sets and ignores warm-ups", () => {
    const plan = planFromRoutineExercise(routine.exercises[1], null, stack)!;
    expect(plan.workingWeight).toBe(kgToGrams(60));
    expect(plan.sets).toHaveLength(3);
    expect(plan.baseRange).toEqual({ lower: 8, upper: 12 });
    expect(plan.sets[0].target).toBe(10);
  });
  it("prefers the heavier weight on a tie", () => {
    const ex = clone(routine.exercises[0]);
    ex.sets[0].weight_kg = 59;
    ex.sets.pop();
    const plan = planFromRoutineExercise(ex, null, stack)!;
    expect(plan.workingWeight).toBe(kgToGrams(59) > kgToGrams(52) ? kgToGrams(59) : kgToGrams(52));
  });
  it("uses the stored base range when given", () => {
    const plan = planFromRoutineExercise(routine.exercises[1], { lower: 6, upper: 10 }, stack)!;
    expect(plan.baseRange).toEqual({ lower: 6, upper: 10 });
  });
  it("is null without working weight or rep_range", () => {
    const noRange = clone(routine.exercises[0]);
    noRange.sets.forEach((s) => (s.rep_range = null));
    expect(planFromRoutineExercise(noRange, null, stack)).toBeNull();
    const noWeight = clone(routine.exercises[0]);
    noWeight.sets.forEach((s) => (s.weight_kg = null));
    expect(planFromRoutineExercise(noWeight, null, stack)).toBeNull();
    const onlyWarm = clone(routine.exercises[0]);
    onlyWarm.sets.forEach((s) => (s.type = "warmup"));
    expect(planFromRoutineExercise(onlyWarm, null, stack)).toBeNull();
  });
});

describe("performedFor", () => {
  it("maps the k-th occurrence of a template to the k-th in the workout", () => {
    const first = performedFor(workout, 1, "TPL-ROW", routine);
    expect(first.sets.map((s) => [s.weight, s.reps, s.working])).toEqual([
      [kgToGrams(20), 10, false],
      [kgToGrams(60), 10, true],
      [kgToGrams(60), 9, true],
      [kgToGrams(60), 8, true],
    ]);
    expect(first.allWorkingSetsLogged).toBe(true);
    const second = performedFor(workout, 4, "TPL-ROW", routine);
    expect(second.sets.map((s) => s.weight)).toEqual([kgToGrams(45), kgToGrams(45)]);
  });
  it("reports a skipped working set", () => {
    const r = performedFor(workout, 2, "TPL-FACE", routine);
    expect(r.allWorkingSetsLogged).toBe(false);
  });
  it("treats an unfinished set (no reps) as not logged", () => {
    const w = clone(workout);
    w.exercises[0].sets[2].reps = null;
    const r = performedFor(w, 0, "TPL-LAT", routine);
    expect(r.sets).toHaveLength(2);
    expect(r.allWorkingSetsLogged).toBe(false);
  });
  it("returns nothing for an out-of-range position or template mismatch", () => {
    const empty = { sets: [], allWorkingSetsLogged: false };
    expect(performedFor(workout, 9, "TPL-ROW", routine)).toEqual(empty);
    expect(performedFor(workout, 0, "TPL-ROW", routine)).toEqual(empty);
  });
  it("returns nothing when the exercise is absent", () => {
    const w = clone(workout);
    w.exercises = w.exercises.filter((e) => e.exercise_template_id !== "TPL-LAT");
    expect(performedFor(w, 0, "TPL-LAT", routine)).toEqual({ sets: [], allWorkingSetsLogged: false });
  });
});
