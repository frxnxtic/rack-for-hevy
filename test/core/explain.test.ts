import { describe, expect, it } from "vitest";
import { explain } from "../../src/core/explain";
import type { ExerciseChange } from "../../src/core/hevyMap";
import type { Reason } from "../../src/core/progression";
import { kgToGrams as kg, lbToGrams } from "../../src/core/weight";

function ch(reason: Reason, afterW: number, beforeW = afterW, after = { lower: 8, upper: 12 }): ExerciseChange {
  return {
    position: 0, templateId: "T", title: "X", reason,
    before: { weightGrams: kg(beforeW), range: { lower: 8, upper: 12 }, rackNote: null },
    after: { weightGrams: kg(afterW), range: after, rackNote: null },
    targets: [12, 11, 11],
    stateBefore: { missStreak: 0, rangeExtended: false },
    stateAfter: { missStreak: 0, rangeExtended: false },
  };
}

describe("explain", () => {
  it("increaseWeight", () =>
    expect(explain(ch({ kind: "increaseWeight", from: kg(52), to: kg(59) }, 59, 52), "kg")).toBe("Rack · 59 kg next: 3×12 closed at 52 kg."));
  it("raiseTargets", () =>
    expect(explain(ch({ kind: "raiseTargets" }, 52), "kg")).toBe("Rack · Targets 12/11/11 at 52 kg."));
  it("deload", () =>
    expect(explain(ch({ kind: "deload", from: kg(52), to: kg(45) }, 45, 52), "kg")).toBe("Rack · 45 kg: two sessions below 8 reps."));
  it("extendRange", () =>
    expect(explain(ch({ kind: "extendRange", to: { lower: 8, upper: 14 } }, 52, 52, { lower: 8, upper: 14 }), "kg")).toBe("Rack · Range 8–14 before the next jump."));
  it("adoptActualWeight", () =>
    expect(explain(ch({ kind: "adoptActualWeight", from: kg(52), to: kg(55) }, 55, 52), "kg")).toBe("Rack · 55 kg: you lifted it last time."));
  it("formats lb", () =>
    expect(explain({ ...ch({ kind: "raiseTargets" }, 52), after: { weightGrams: lbToGrams(45), range: { lower: 8, upper: 12 }, rackNote: null } }, "lbs")).toBe("Rack · Targets 12/11/11 at 45 lb."));
  it("none yields an empty string", () => expect(explain(ch({ kind: "none" }, 52), "kg")).toBe(""));
});
