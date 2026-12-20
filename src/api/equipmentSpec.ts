import type { EquipmentKind, EquipmentSpec, PlatePair } from "../core/equipment";

export const MAX_GRAMS = 500_000;
export const MAX_WEIGHTS = 200;
export const MAX_PAIRS = 20;
/** loads() enumerates distinct plate subset sums; cap their number. */
const MAX_DISTINCT_SUMS = 20_000;
const MAX_PLATE_KINDS = 30;
/** Inner-loop steps of the distinct-sum enumeration: bounds the CPU cost of validation itself. */
const MAX_STEPS = 200_000;

export class SpecError extends Error {
  constructor(public detail: string) {
    super(detail);
    this.name = "SpecError";
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

function weights(v: unknown, field: string): number[] {
  if (!Array.isArray(v)) throw new SpecError(`${field} must be an array`);
  if (v.length > MAX_WEIGHTS) throw new SpecError(`${field} has more than ${MAX_WEIGHTS} entries`);
  for (const w of v) if (!isInt(w, 1, MAX_GRAMS)) throw new SpecError(`${field} must be integer grams between 1 and ${MAX_GRAMS}`);
  return [...(v as number[])];
}

function plates(v: unknown): PlatePair[] {
  if (!Array.isArray(v)) throw new SpecError("plates must be an array");
  if (v.length > MAX_PLATE_KINDS) throw new SpecError(`plates has more than ${MAX_PLATE_KINDS} entries`);
  const out = v.map((p): PlatePair => {
    if (!isObj(p) || !isInt(p.weight, 1, MAX_GRAMS)) throw new SpecError(`plate weight must be integer grams between 1 and ${MAX_GRAMS}`);
    if (!isInt(p.pairs, 0, MAX_PAIRS)) throw new SpecError(`plate pairs must be an integer between 0 and ${MAX_PAIRS}`);
    return { weight: p.weight, pairs: p.pairs };
  });
  // Same enumeration as loads(), aborted as soon as it gets too large.
  let steps = 0;
  let sums = new Set<number>([0]);
  for (const plate of out) {
    const next = new Set<number>();
    for (const sum of sums) {
      for (let n = 0; n <= plate.pairs; n++) {
        next.add(sum + plate.weight * n);
        if (next.size > MAX_DISTINCT_SUMS || ++steps > MAX_STEPS) throw new SpecError("too_many_plate_combinations");
      }
    }
    sums = next;
  }
  return out;
}

/** Validates an untrusted spec and returns a clean copy (unknown fields dropped). */
export function parseSpec(input: unknown): EquipmentSpec {
  if (!isObj(input) || !isObj(input.kind)) throw new SpecError("spec.kind is required");
  const k = input.kind;
  let kind: EquipmentKind;
  switch (k.type) {
    case "machineStack": {
      kind = { type: "machineStack", weights: weights(k.weights, "weights") };
      if (k.addOn !== undefined) {
        if (!isInt(k.addOn, 1, MAX_GRAMS)) throw new SpecError(`addOn must be integer grams between 1 and ${MAX_GRAMS}`);
        kind.addOn = k.addOn;
      }
      break;
    }
    case "dumbbells":
    case "fixed":
      kind = { type: k.type, weights: weights(k.weights, "weights") };
      break;
    case "barbell":
      if (!isInt(k.bar, 1, MAX_GRAMS)) throw new SpecError(`bar must be integer grams between 1 and ${MAX_GRAMS}`);
      kind = { type: "barbell", bar: k.bar, plates: plates(k.plates) };
      break;
    case "plateLoaded":
      if (!isInt(k.base, 0, MAX_GRAMS)) throw new SpecError(`base must be integer grams between 0 and ${MAX_GRAMS}`);
      if (typeof k.perSide !== "boolean") throw new SpecError("perSide must be a boolean");
      kind = { type: "plateLoaded", base: k.base, plates: plates(k.plates), perSide: k.perSide };
      break;
    case "bodyweight":
      kind = { type: "bodyweight", addOns: weights(k.addOns, "addOns") };
      break;
    default:
      throw new SpecError("unknown equipment type");
  }
  return { kind };
}
