import { describe, expect, it } from "vitest";
import { learnWeight, loads, nearest, nextLoad, type EquipmentSpec } from "../../src/core/equipment";
import { kgToGrams as kg, gramsToKg, lbToGrams as lb } from "../../src/core/weight";

const latStack: EquipmentSpec = {
  kind: { type: "machineStack", weights: [52, 59, 66, 73].map(kg) },
};

describe("equipment", () => {
  it("stack next up", () => expect(nextLoad(latStack, kg(59), "up")).toBe(kg(66)));
  it("stack top has no next", () => expect(nextLoad(latStack, kg(73), "up")).toBeNull());
  it("stack next down", () => expect(nextLoad(latStack, kg(59), "down")).toBe(kg(52)));
  it("stack bottom has no previous", () => expect(nextLoad(latStack, kg(52), "down")).toBeNull());

  it("nearest snaps removed weight", () => {
    expect(nearest(latStack, kg(62))).toBe(kg(59));
    expect(nearest(latStack, kg(63))).toBe(kg(66));
  });
  it("nearest tie goes up", () => expect(nearest(latStack, kg(62.5))).toBe(kg(66)));
  it("nearest on empty list returns input", () => {
    const empty: EquipmentSpec = { kind: { type: "fixed", weights: [] } };
    expect(nearest(empty, kg(5))).toBe(kg(5));
  });

  it("stack add-on", () => {
    const s: EquipmentSpec = {
      kind: { type: "machineStack", weights: [kg(11), kg(18)], addOn: kg(2.5) },
    };
    expect(loads(s)).toEqual([kg(11), kg(13.5), kg(18), kg(20.5)]);
  });
  it("stack add-on deduplicates", () => {
    const s: EquipmentSpec = {
      kind: { type: "machineStack", weights: [kg(11), kg(13.5)], addOn: kg(2.5) },
    };
    expect(loads(s)).toEqual([kg(11), kg(13.5), kg(16)]);
  });
  // The Swift perSide flag on a stack never changed loads; the TS spec has no such flag.
  it("stack without add-on lists weights as is", () => {
    const s: EquipmentSpec = { kind: { type: "machineStack", weights: [kg(11), kg(18)] } };
    expect(loads(s)).toEqual([kg(11), kg(18)]);
  });

  it("barbell combos", () => {
    const b: EquipmentSpec = {
      kind: {
        type: "barbell",
        bar: kg(20),
        plates: [{ weight: kg(10), pairs: 1 }, { weight: kg(2.5), pairs: 1 }],
      },
    };
    expect(loads(b)).toEqual([kg(20), kg(25), kg(40), kg(45)]);
  });
  it("barbell deduplicates equal sums", () => {
    // 10 per side arrives as one 10 plate or as two 5 plates: one load, not two
    const b: EquipmentSpec = {
      kind: {
        type: "barbell",
        bar: kg(20),
        plates: [{ weight: kg(10), pairs: 1 }, { weight: kg(5), pairs: 2 }],
      },
    };
    expect(loads(b)).toEqual([kg(20), kg(30), kg(40), kg(50), kg(60)]);
  });

  it("plateLoaded double sided", () => {
    const p: EquipmentSpec = {
      kind: { type: "plateLoaded", base: kg(20), plates: [{ weight: kg(10), pairs: 1 }], perSide: false },
    };
    expect(loads(p)).toEqual([kg(20), kg(40)]);
  });
  it("plateLoaded per side uses single side sum", () => {
    const p: EquipmentSpec = {
      kind: { type: "plateLoaded", base: kg(20), plates: [{ weight: kg(10), pairs: 1 }], perSide: true },
    };
    expect(loads(p)).toEqual([kg(20), kg(30)]);
  });

  it("dumbbells only listed", () => {
    const d: EquipmentSpec = { kind: { type: "dumbbells", weights: [kg(20), kg(22), kg(24)] } };
    expect(nextLoad(d, kg(22), "up")).toBe(kg(24));
    expect(nextLoad(d, kg(22), "down")).toBe(kg(20));
    expect(loads(d)).toEqual([kg(20), kg(22), kg(24)]);
  });

  it("fixed sorts and deduplicates", () => {
    const f: EquipmentSpec = { kind: { type: "fixed", weights: [kg(30), kg(10), kg(30)] } };
    expect(loads(f)).toEqual([kg(10), kg(30)]);
  });

  it("bodyweight add-ons", () => {
    const bw: EquipmentSpec = { kind: { type: "bodyweight", addOns: [kg(2), kg(4)] } };
    expect(nextLoad(bw, 0, "up")).toBe(kg(2));
    expect(loads(bw)).toEqual([0, kg(2), kg(4)]);
  });

  // Review Focus 3: lb users stay exactly on the equipment grid after a kg<->lb round trip.
  it("lb dumbbells snap and step on the lb grid", () => {
    const d: EquipmentSpec = {
      kind: { type: "dumbbells", weights: [5, 10, 15, 20, 25, 30, 35, 40, 45, 50].map(lb) },
    };
    expect(nearest(d, lb(22.4))).toBe(lb(20));
    expect(nextLoad(d, lb(20), "up")).toBe(lb(25));
    expect(kg(gramsToKg(lb(25)))).toBe(lb(25));
  });
  it("lb plates survive the kg round trip", () => {
    const b: EquipmentSpec = {
      kind: {
        type: "barbell",
        bar: lb(45),
        plates: [45, 25, 10, 5, 2.5].map((w) => ({ weight: lb(w), pairs: 2 })),
      },
    };
    for (const g of loads(b)) expect(kg(gramsToKg(g))).toBe(g);
  });
});

describe("learnWeight", () => {
  const stack: EquipmentSpec = { kind: { type: "machineStack", weights: [40000, 46000, 79000] } };
  it("adds an unreachable weight to a stack, sorted", () => {
    const l = learnWeight(stack, 86000);
    expect(l && l.kind.type === "machineStack" && l.kind.weights).toEqual([40000, 46000, 79000, 86000]);
    const m = learnWeight(stack, 50000);
    expect(m && m.kind.type === "machineStack" && m.kind.weights).toEqual([40000, 46000, 50000, 79000]);
  });
  it("returns null for a reachable weight (±1 g) and for zero", () => {
    expect(learnWeight(stack, 46001)).toBeNull();
    expect(learnWeight(stack, 0)).toBeNull();
  });
  it("adds to bodyweight add-ons; leaves plate equipment alone", () => {
    const bw = learnWeight({ kind: { type: "bodyweight", addOns: [5000] } }, 7500);
    expect(bw && bw.kind.type === "bodyweight" && bw.kind.addOns).toEqual([5000, 7500]);
    expect(learnWeight({ kind: { type: "barbell", bar: 20000, plates: [{ weight: 20000, pairs: 1 }] } }, 81000)).toBeNull();
    expect(learnWeight({ kind: { type: "plateLoaded", base: 0, plates: [{ weight: 20000, pairs: 1 }], perSide: true } }, 33000)).toBeNull();
  });
  it("first weighted set on bodyweight with no add-ons is learned, not treated as a typo", () => {
    const bw = learnWeight({ kind: { type: "bodyweight", addOns: [] } }, 10000, 0);
    expect(bw && bw.kind.type === "bodyweight" && bw.kind.addOns).toEqual([10000]);
    // with a basis, a 10× jump is still a typo
    expect(learnWeight(stack, 860000, 86000)).toBeNull();
  });
  it("tolerance is 10 g: lb rounding makes no near-duplicate rung", () => {
    const lbStack: EquipmentSpec = { kind: { type: "machineStack", weights: [45360] } };
    expect(learnWeight(lbStack, 45359)).toBeNull();
    expect(learnWeight(lbStack, 45370)).toBeNull();
    const l = learnWeight(lbStack, 47627);
    expect(l && l.kind.type === "machineStack" && l.kind.weights).toEqual([45360, 47627]);
  });
  it("does not learn a likely typo (> 2x planned and > 1.5x the top rung) or a spec the limits reject", () => {
    expect(learnWeight(stack, 860000, 86000)).toBeNull();
    expect(learnWeight(stack, 8_600_000, 86000)).toBeNull();
    expect(learnWeight(stack, 86000, 86000)).not.toBeNull();
    expect(learnWeight({ kind: { type: "machineStack", weights: [1000] } }, 600_000, 600_000)).toBeNull();
  });
  it("does not mutate the input", () => {
    learnWeight(stack, 86000);
    expect(stack.kind.type === "machineStack" && stack.kind.weights).toEqual([40000, 46000, 79000]);
  });
});
