import type { EquipmentKind, EquipmentSpec, PlatePair } from "../core/equipment";

export const MAX_GRAMS = 500_000;
export const MAX_WEIGHTS = 200;
export const MAX_PAIRS = 20;
/** Plate subset sums are enumerated by loads(); cap the raw number of combinations. */
const MAX_COMBINATIONS = 1_000_000;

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
  if (v.length > MAX_WEIGHTS) throw new SpecError(`plates has more than ${MAX_WEIGHTS} entries`);
  let combos = 1;
  return v.map((p): PlatePair => {
    if (!isObj(p) || !isInt(p.weight, 1, MAX_GRAMS)) throw new SpecError(`plate weight must be integer grams between 1 and ${MAX_GRAMS}`);
    if (!isInt(p.pairs, 0, MAX_PAIRS)) throw new SpecError(`plate pairs must be an integer between 0 and ${MAX_PAIRS}`);
    combos *= p.pairs + 1;
    if (combos > MAX_COMBINATIONS) throw new SpecError("too many plate combinations");
    return { weight: p.weight, pairs: p.pairs };
  });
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
