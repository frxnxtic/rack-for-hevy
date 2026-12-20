import { describe, expect, it } from "vitest";
import routineFixture from "../fixtures/routine-pull.json";
import type { HevyRoutine } from "../../src/hevy/types";
import type { ExerciseChange } from "../../src/core/hevyMap";
import { routineShows } from "../../src/core/routineMatch";

const base = routineFixture as unknown as HevyRoutine;
const clone = <T>(v: T): T => structuredClone(v);

function change(over: { weightGrams?: number; rackNote?: string | null } = {}): ExerciseChange {
  const side = { weightGrams: over.weightGrams ?? 52000, range: { lower: 8, upper: 12 }, rackNote: over.rackNote ?? null };
  return {
    position: 0,
    templateId: "TPL-LAT",
    title: "Lat Pulldown",
    reason: { kind: "none" },
    before: side,
    after: side,
    targets: [12, 12, 12],
    stateBefore: { missStreak: 0, rangeExtended: false },
    stateAfter: { missStreak: 0, rangeExtended: false },
  } as ExerciseChange;
}

describe("routineShows", () => {
  it("matches the exact weight, range and note", () => {
    expect(routineShows(base, change(), "before")).toBe(true);
  });

  it("tolerates 1 g of weight rounding (lb user: 1.134 kg stored vs 1133.98 g)", () => {
    const r = clone(base);
    for (const s of r.exercises[0].sets) s.weight_kg = 1.134;
    expect(routineShows(r, change({ weightGrams: 1133.98 }), "before")).toBe(true);
    expect(routineShows(r, change({ weightGrams: 1136 }), "before")).toBe(false);
  });

  it("compares the Rack note as trimmed text", () => {
    const r = clone(base);
    r.exercises[0].pinned_notes = [{ id: "n", content: "Rack · 59 kg next.  ", created_at: "" }];
    expect(routineShows(r, change({ rackNote: "Rack · 59 kg next." }), "before")).toBe(true);
    expect(routineShows(r, change({ rackNote: "Rack · 60 kg next." }), "before")).toBe(false);
  });

  it("is false for another template at the position", () => {
    const c = change();
    c.templateId = "TPL-ROW";
    expect(routineShows(base, c, "before")).toBe(false);
  });
});
