import { describe, expect, it } from "vitest";
import { kgToGrams as kg } from "../../src/core/weight";
import type { EquipmentSpec } from "../../src/core/equipment";
import {
  DEFAULT_RULE,
  progress,
  type ExercisePlan,
  type PerformedSet,
  type ProgressState,
  type RepRange,
  type SetTarget,
} from "../../src/core/progression";

const range = (lower: number, upper: number): RepRange => ({ lower, upper });
const fresh: ProgressState = { missStreak: 0, rangeExtended: false };

function workingSets(r: RepRange, count: number): SetTarget[] {
  return Array.from({ length: count }, () => ({ range: { ...r }, target: r.lower }));
}

function base(w: number, equipment: EquipmentSpec, r: RepRange, sets: number): ExercisePlan {
  return { workingWeight: kg(w), sets: workingSets(r, sets), baseRange: { ...r }, equipment, rule: { ...DEFAULT_RULE } };
}

function stackPlan(w: number, stack: number[], r: RepRange, sets: number): ExercisePlan {
  return base(w, { kind: { type: "machineStack", weights: stack.map(kg) } }, r, sets);
}

function barPlan(w: number, bar: number, r: RepRange, sets: number): ExercisePlan {
  const plates = [
    { weight: kg(20), pairs: 2 },
    { weight: kg(10), pairs: 2 },
    { weight: kg(5), pairs: 1 },
    { weight: kg(2.5), pairs: 1 },
    { weight: kg(1.25), pairs: 1 },
  ];
  return base(w, { kind: { type: "barbell", bar: kg(bar), plates } }, r, sets);
}

function bodyweightPlan(w: number, addOns: number[], r: RepRange, sets: number): ExercisePlan {
  return base(w, { kind: { type: "bodyweight", addOns: addOns.map(kg) } }, r, sets);
}

function done(w: number, reps: number[]): PerformedSet[] {
  return reps.map((n) => ({ weight: kg(w), reps: n, working: true }));
}

describe("progress", () => {
  it("lat pulldown: all at top adds weight", () => {
    const r = progress(stackPlan(59, [52, 59, 66, 73], range(10, 15), 3), fresh, done(59, [15, 15, 15]), true);
    expect(r.plan.workingWeight).toBe(kg(66));
    expect(r.reason).toEqual({ kind: "increaseWeight", from: kg(59), to: kg(66) });
    expect(r.plan.sets.every((s) => s.target === 10)).toBe(true);
  });

  it("lateral raise: big step extends range, then adds", () => {
    const p = stackPlan(11, [11, 18, 25], range(15, 18), 3);
    const r1 = progress(p, fresh, done(11, [18, 18, 18]), true);
    expect(r1.reason).toEqual({ kind: "extendRange", to: range(15, 20) });
    const r2 = progress(r1.plan, r1.state, done(11, [20, 20, 20]), true);
    expect(r2.plan.workingWeight).toBe(kg(18));
    expect(r2.plan.sets[0].range).toEqual(range(15, 18));
  });

  it("bench: raises the weakest target", () => {
    const r = progress(barPlan(60, 20, range(7, 10), 3), fresh, done(60, [8, 8, 7]), true);
    expect(r.plan.sets.map((s) => s.target)).toEqual([8, 8, 8]);
    expect(r.plan.workingWeight).toBe(kg(60));
  });

  it("top of stack never invents weight", () => {
    const r = progress(
      stackPlan(73, [52, 59, 66, 73], range(10, 15), 3),
      { missStreak: 0, rangeExtended: true },
      done(73, [17, 17, 17]),
      true,
    );
    expect(r.plan.workingWeight).toBe(kg(73));
    expect(r.reason).toEqual({ kind: "none" });
  });

  it("top of stack extends range first", () => {
    const r = progress(stackPlan(73, [52, 59, 66, 73], range(10, 15), 3), fresh, done(73, [15, 15, 15]), true);
    expect(r.reason).toEqual({ kind: "extendRange", to: range(10, 17) });
    expect(r.state.rangeExtended).toBe(true);
  });

  it("deload after two misses", () => {
    const p = stackPlan(66, [52, 59, 66, 73], range(10, 15), 3);
    const r1 = progress(p, fresh, done(66, [10, 9, 8]), true);
    expect(r1.plan.workingWeight).toBe(kg(66));
    const r2 = progress(r1.plan, r1.state, done(66, [10, 9, 8]), true);
    expect(r2.reason).toEqual({ kind: "deload", from: kg(66), to: kg(59) });
    expect(r2.state.missStreak).toBe(0);
    expect(r2.plan.sets.every((s) => s.target === 10 && s.range.lower === 10 && s.range.upper === 15)).toBe(true);
    expect(r2.state.rangeExtended).toBe(false);
  });

  it("deload restores the base range", () => {
    const p = stackPlan(66, [52, 59, 66, 73], range(10, 15), 3);
    for (const s of p.sets) s.range = range(10, 17);
    const r = progress(p, { missStreak: 1, rangeExtended: true }, done(66, [9, 9, 9]), true);
    expect(r.reason).toEqual({ kind: "deload", from: kg(66), to: kg(59) });
    expect(r.plan.sets.every((s) => s.target === 10 && s.range.upper === 15)).toBe(true);
    expect(r.state.rangeExtended).toBe(false);
  });

  it("deload with no lower load is none", () => {
    const p = stackPlan(52, [52, 59], range(10, 15), 3);
    const r = progress(p, { missStreak: 1, rangeExtended: false }, done(52, [8, 8, 8]), true);
    expect(r.reason).toEqual({ kind: "none" });
    expect(r.plan).toEqual(p);
    expect(r.state.missStreak).toBe(0);
  });

  it("misses must be consecutive", () => {
    const p = stackPlan(66, [52, 59, 66, 73], range(10, 15), 3);
    const r1 = progress(p, fresh, done(66, [10, 9, 8]), true);
    const r2 = progress(r1.plan, r1.state, done(66, [12, 12, 12]), true);
    expect(r2.state.missStreak).toBe(0);
    const r3 = progress(r2.plan, r2.state, done(66, [10, 9, 8]), true);
    expect(r3.plan.workingWeight).toBe(kg(66));
    expect(r3.reason).toEqual({ kind: "none" });
  });

  it("adopting the actual weight resets the miss streak", () => {
    const r = progress(
      stackPlan(59, [52, 59, 66, 73], range(10, 15), 3),
      { missStreak: 1, rangeExtended: false },
      done(66, [11, 10, 10]),
      true,
    );
    expect(r.state.missStreak).toBe(0);
  });

  it("weight near planned is not adopted", () => {
    const r = progress(stackPlan(59, [52, 59, 66, 73], range(10, 15), 3), fresh, done(60, [15, 15, 15]), true);
    expect(r.reason).toEqual({ kind: "increaseWeight", from: kg(59), to: kg(66) });
  });

  it("actual weight becomes working weight", () => {
    const r = progress(stackPlan(59, [52, 59, 66, 73], range(10, 15), 3), fresh, done(66, [11, 10, 10]), true);
    expect(r.reason).toEqual({ kind: "adoptActualWeight", from: kg(59), to: kg(66) });
    expect(r.plan.workingWeight).toBe(kg(66));
    expect(r.plan.sets.map((s) => s.target)).toEqual([11, 10, 10]);
  });

  it("barbell: a logged weight the plates cannot make is kept, never snapped down", () => {
    const r = progress(barPlan(70, 20, range(8, 12), 3), fresh, done(81, [10, 10, 10]), true);
    expect(r.plan.workingWeight).toBe(kg(81));
    expect(r.reason).toEqual({ kind: "adoptActualWeight", from: kg(70), to: kg(81) });
  });

  it("barbell: a logged weight the plates can make is adopted as is", () => {
    const r = progress(barPlan(70, 20, range(8, 12), 3), fresh, done(82.5, [10, 10, 10]), true);
    expect(r.plan.workingWeight).toBe(kg(82.5));
  });

  it("barbell: planned weight equal to the logged one is not adopted", () => {
    const r = progress(barPlan(81, 20, range(8, 12), 3), fresh, done(81, [10, 10, 10]), true);
    expect(r.reason).toEqual({ kind: "raiseTargets" });
    expect(r.plan.workingWeight).toBe(kg(81));
  });

  it("top of the ladder after learning 86: all reps at the top hold instead of dropping", () => {
    const r = progress(stackPlan(86, [40, 46, 52, 58, 66, 72, 79, 86], range(8, 12), 3), fresh, done(86, [12, 12, 12]), true);
    expect(r.plan.workingWeight).toBe(kg(86));
    expect(r.reason.kind).toBe("extendRange");
    const again = progress(r.plan, r.state, done(86, [14, 14, 14]), true);
    expect(again.plan.workingWeight).toBe(kg(86));
    expect(again.reason).toEqual({ kind: "none" });
  });

  it("warmups are ignored and incomplete workouts leave the plan unchanged", () => {
    const p = stackPlan(59, [52, 59, 66, 73], range(10, 15), 3);
    const warm: PerformedSet = { weight: kg(20), reps: 10, working: false };
    const r = progress(p, fresh, [warm, ...done(59, [15, 15])], false);
    expect(r.reason).toEqual({ kind: "none" });
    expect(r.plan).toEqual(p);
  });

  it("knee raise gets the first add-on", () => {
    const r = progress(bodyweightPlan(0, [2, 4], range(13, 15), 3), fresh, done(0, [15, 15, 15]), true);
    expect(r.plan.workingWeight).toBe(kg(2));
  });
});
