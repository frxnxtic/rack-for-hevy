import { sameWeight, type Grams } from "./weight";

export type PlatePair = { weight: Grams; pairs: number };

export type EquipmentKind =
  | { type: "machineStack"; weights: Grams[]; addOn?: Grams }
  | { type: "dumbbells"; weights: Grams[] }
  | { type: "fixed"; weights: Grams[] }
  | { type: "barbell"; bar: Grams; plates: PlatePair[] }
  | { type: "plateLoaded"; base: Grams; plates: PlatePair[]; perSide: boolean }
  | { type: "bodyweight"; addOns: Grams[] };

export type EquipmentSpec = { kind: EquipmentKind };

/** All sums of plate subsets: for each denomination take 0..pairs plates. */
function plateSums(plates: PlatePair[]): Grams[] {
  let sums = new Set<Grams>([0]);
  for (const plate of plates) {
    const next = new Set<Grams>();
    for (const sum of sums) {
      for (let count = 0; count <= Math.max(plate.pairs, 0); count++) {
        next.add(sum + plate.weight * count);
      }
    }
    sums = next;
  }
  return [...sums];
}

const loadsCache = new WeakMap<EquipmentSpec, Grams[]>();

/** Every settable weight, ascending, no duplicates. Memoised per spec object (specs are never mutated). */
export function loads(spec: EquipmentSpec): Grams[] {
  let out = loadsCache.get(spec);
  if (!out) {
    out = computeLoads(spec);
    loadsCache.set(spec, out);
  }
  return out;
}

function computeLoads(spec: EquipmentSpec): Grams[] {
  const k = spec.kind;
  let raw: Grams[];
  switch (k.type) {
    case "machineStack":
      raw = k.addOn === undefined ? k.weights : [...k.weights, ...k.weights.map((w) => w + k.addOn!)];
      break;
    case "dumbbells":
    case "fixed":
      raw = k.weights;
      break;
    case "barbell":
      raw = plateSums(k.plates).map((s) => k.bar + s * 2);
      break;
    case "plateLoaded": {
      const m = k.perSide ? 1 : 2;
      raw = plateSums(k.plates).map((s) => k.base + s * m);
      break;
    }
    case "bodyweight":
      raw = [0, ...k.addOns];
      break;
  }
  return [...new Set(raw)].sort((a, b) => a - b);
}

/** Next weight in direction `dir` from `after`, or null if there is none. */
export function nextLoad(spec: EquipmentSpec, after: Grams, dir: "up" | "down"): Grams | null {
  const all = loads(spec);
  if (dir === "up") return all.find((w) => w > after) ?? null;
  for (let i = all.length - 1; i >= 0; i--) if (all[i] < after) return all[i];
  return null;
}

/** Closest real weight; ties go to the larger; an empty list returns the input. */
export function nearest(spec: EquipmentSpec, target: Grams): Grams {
  const all = loads(spec);
  if (all.length === 0) return target;
  let best = all[0];
  for (const c of all.slice(1)) {
    const cd = Math.abs(c - target);
    const bd = Math.abs(best - target);
    if (cd < bd || (cd === bd && c > best)) best = c;
  }
  return best;
}

/**
 * A weight the user logged on working sets exists in their gym. Returns a new spec that can
 * make `weight`, or null when it already can (±1 g), when there is nothing to learn (zero),
 * or when plates define the loads (barbell, plateLoaded). Never mutates `spec`.
 */
export function learnWeight(spec: EquipmentSpec, weight: Grams): EquipmentSpec | null {
  if (weight <= 0 || loads(spec).some((w) => sameWeight(w, weight))) return null;
  const k = spec.kind;
  const add = (list: Grams[]): Grams[] => [...list, weight].sort((a, b) => a - b);
  switch (k.type) {
    case "machineStack":
    case "dumbbells":
    case "fixed":
      return { kind: { ...k, weights: add(k.weights) } };
    case "bodyweight":
      return { kind: { ...k, addOns: add(k.addOns) } };
    case "barbell":
    case "plateLoaded":
      return null;
  }
}
