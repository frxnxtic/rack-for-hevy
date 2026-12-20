import { describe, expect, it } from "vitest";
import { guessGym } from "../../src/core/gymGuess";
import { kgToGrams, lbToGrams } from "../../src/core/weight";
import { loads } from "../../src/core/equipment";
import type { HevyExerciseTemplate, HevyHistoryEntry } from "../../src/hevy/types";

const tpl = (id: string, equipment: string, title = id): HevyExerciseTemplate => ({
  id, title, type: "weight_reps", primary_muscle_group: "chest", secondary_muscle_groups: [],
  equipment, is_custom: false, thumbnail_url: null,
});
const set = (templateId: string, kg: number | null, reps: number | null = 10, type = "normal"): HevyHistoryEntry => ({
  workout_id: "w", workout_title: "t", workout_start_time: "", workout_end_time: "",
  exercise_template_id: templateId, weight_kg: kg, reps, distance_meters: null,
  duration_seconds: null, rpe: null, custom_metric: null, set_type: type,
});
const item = (id: string, equipment: string, kgs: number[], title?: string) => ({
  templateId: id, template: tpl(id, equipment, title), history: kgs.map((k) => set(id, k)),
});
const g = (...kgs: number[]) => kgs.map(kgToGrams);

describe("guessGym", () => {
  it("completes a machine stack with the most common step", () => {
    const [eq] = guessGym([item("a", "machine", [11.3, 18.1, 24.9, 52.2])], "kg");
    expect(eq.spec.kind.type).toBe("machineStack");
    expect(loads(eq.spec)).toEqual(g(11.3, 18.1, 24.9, 31.7, 38.5, 45.3, 52.2));
    expect(eq.name).toBe("Cable / machine 1");
  });

  it("merges machines with the same ladder", () => {
    const r = guessGym([item("a", "machine", [10, 20, 30]), item("b", "machine", [30, 20, 10])], "kg");
    expect(r).toHaveLength(1);
    expect(r[0].templateIds).toEqual(["a", "b"]);
  });

  it("keeps different ladders apart with stable ids", () => {
    const input = [item("a", "machine", [10, 20, 30]), item("b", "machine", [5, 10, 15])];
    const r = guessGym(input, "kg");
    expect(r.map((e) => e.name)).toEqual(["Cable / machine 1", "Cable / machine 2"]);
    expect(guessGym(input, "kg").map((e) => e.id)).toEqual(r.map((e) => e.id));
    expect(new Set(r.map((e) => e.id)).size).toBe(2);
  });

  it("dumbbells 10/12.5/17.5 fill to 15 (tie -> smaller step)", () => {
    const [eq] = guessGym([item("d", "dumbbell", [10, 12.5, 17.5])], "kg");
    expect(eq.spec.kind.type).toBe("dumbbells");
    expect(loads(eq.spec)).toEqual(g(10, 12.5, 15, 17.5));
    expect(eq.name).toBe("Dumbbells");
  });

  it("ignores warmup, dropset and empty reps", () => {
    const h = [set("d", 5, 10, "warmup"), set("d", 6, 10, "dropset"), set("d", 7, null), set("d", 8, 0),
      set("d", 20, 8, "failure"), set("d", 30, 8)];
    const [eq] = guessGym([{ templateId: "d", template: tpl("d", "dumbbell"), history: h }], "kg");
    expect(loads(eq.spec)).toEqual(g(20, 30));
  });

  it("empty history does not throw", () => {
    const [eq] = guessGym([{ templateId: "m", template: tpl("m", "machine"), history: [] }], "kg");
    expect(loads(eq.spec)).toEqual([]);
  });

  it("single weight is kept as-is", () => {
    const [eq] = guessGym([item("m", "machine", [40, 40])], "kg");
    expect(loads(eq.spec)).toEqual(g(40));
  });

  it("barbell and plate defaults per unit", () => {
    const kg = guessGym([item("b", "barbell", [60]), item("p", "plate", [100])], "kg");
    expect(kg[0].spec.kind).toMatchObject({ type: "barbell", bar: kgToGrams(20) });
    expect(kg[1].spec.kind).toMatchObject({ type: "plateLoaded", base: 0, perSide: true });
    expect(kg[1].name).toBe("Plate-loaded");
    const lb = guessGym([item("b", "barbell", [60])], "lbs");
    expect(lb[0].spec.kind).toMatchObject({ type: "barbell", bar: lbToGrams(45) });
    expect(lb[0].name).toBe("Barbell");
  });

  it("bodyweight keeps positive weights; fixed is per exercise", () => {
    const r = guessGym([item("pu", "none", [0, 10, 5]), item("x", "other", [7], "Odd Thing")], "kg");
    expect(r[0].spec.kind).toEqual({ type: "bodyweight", addOns: g(5, 10) });
    expect(r[0].name).toBe("Bodyweight");
    expect(r[1].name).toBe("Odd Thing");
    expect(r[1].spec.kind.type).toBe("fixed");
    expect(r[1].templateIds).toEqual(["x"]);
  });

  it("kettlebells are separate and not gap-filled", () => {
    const r = guessGym([item("d", "dumbbell", [10, 12.5, 17.5]), item("k", "kettlebell", [16, 24])], "kg");
    expect(r.map((e) => e.name)).toEqual(["Dumbbells", "Kettlebells"]);
    expect(r[1].id).toBe("kettlebells");
    expect(loads(r[0].spec)).toEqual(g(10, 12.5, 15, 17.5));
    expect(loads(r[1].spec)).toEqual(g(16, 24));
  });

  it("implausible step ratio returns observed only, fast", () => {
    const t0 = Date.now();
    const [eq] = guessGym([item("m", "machine", [10, 10.001, 200])], "kg");
    expect(Date.now() - t0).toBeLessThan(500);
    expect(loads(eq.spec)).toEqual(g(10, 10.001, 200));
  });

  it("does not invent a point above the observed max", () => {
    const [eq] = guessGym([item("m", "machine", [10, 20, 36])], "kg");
    expect(loads(eq.spec)).toEqual(g(10, 20, 30, 36));
  });

  it("a weight half-way between points snaps only to the lower point", () => {
    const [eq] = guessGym([item("m", "machine", [10, 20, 25, 40, 50])], "kg");
    expect(loads(eq.spec)).toEqual(g(10, 20, 25, 30, 40, 50));
    const [t] = guessGym([item("m", "machine", [10, 20, 30, 45])], "kg");
    expect(loads(t.spec)).toEqual(g(10, 20, 30, 45));
  });

  it("empty-history machines get distinct deterministic ids", () => {
    const input = [item("a", "machine", []), item("b", "machine", [])];
    const r = guessGym(input, "kg");
    expect(r.map((e) => e.id)).toEqual(["machine-empty-a", "machine-empty-b"]);
    expect(guessGym(input, "kg").map((e) => e.id)).toEqual(r.map((e) => e.id));
  });
});
