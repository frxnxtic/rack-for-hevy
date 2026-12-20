import { nearest, nextLoad, type EquipmentSpec } from "./equipment";
import { sameWeight, type Grams } from "./weight";

export type RepRange = { lower: number; upper: number };
export type SetTarget = { range: RepRange; target: number };

export type Rule = { bigStepThreshold: number; bigStepRepExtension: number; deloadAfterMisses: number };
export const DEFAULT_RULE: Rule = { bigStepThreshold: 0.2, bigStepRepExtension: 2, deloadAfterMisses: 2 };

export type ProgressState = { missStreak: number; rangeExtended: boolean };

export type ExercisePlan = {
  workingWeight: Grams;
  /** Working sets only. */
  sets: SetTarget[];
  baseRange: RepRange;
  equipment: EquipmentSpec;
  rule: Rule;
};

export type PerformedSet = { weight: Grams; reps: number; working: boolean };

export type Reason =
  | { kind: "none" }
  | { kind: "increaseWeight"; from: Grams; to: Grams }
  | { kind: "raiseTargets" }
  | { kind: "extendRange"; to: RepRange }
  | { kind: "deload"; from: Grams; to: Grams }
  | { kind: "adoptActualWeight"; from: Grams; to: Grams };

export type ProgressResult = { plan: ExercisePlan; state: ProgressState; reason: Reason };

const NONE: Reason = { kind: "none" };

/**
 * Double progression. Rules apply in order (adopt → miss → advance → raiseTargets);
 * the first that fires wins. Inputs are never mutated. Callers must persist
 * `result.state` even when `reason` is none: a miss changes `missStreak` silently.
 */
export function progress(
  plan: ExercisePlan,
  state: ProgressState,
  performed: PerformedSet[],
  allWorkingSetsLogged: boolean,
): ProgressResult {
  const working = performed.filter((s) => s.working);
  const range = plan.sets[0]?.range;
  if (!allWorkingSetsLogged || working.length === 0 || range === undefined) {
    return { plan, state, reason: NONE };
  }
  return (
    adoptActualWeight(plan, state, working) ??
    registerMiss(plan, state, working, range) ??
    advance(plan, state, working, range) ??
    raiseTargets(plan, state, working)
  );
}

/** Majority weight of the working sets among `performed`; null if there are none. */
export function workingMajority(performed: PerformedSet[]): Grams | null {
  const working = performed.filter((s) => s.working);
  return working.length === 0 ? null : majorityWeight(working);
}

/** Weight of most working sets; ties go to the heavier. */
function majorityWeight(working: PerformedSet[]): Grams {
  const counts = new Map<Grams, number>();
  for (const s of working) counts.set(s.weight, (counts.get(s.weight) ?? 0) + 1);
  let best: Grams | undefined;
  let bestCount = -1;
  for (const [w, c] of counts) {
    if (c > bestCount || (c === bestCount && best !== undefined && w > best)) {
      best = w;
      bestCount = c;
    }
  }
  return best as Grams;
}

/** Per-set target = reps clamped into the range; sets not performed fall back to the lower bound. */
function targets(plan: ExercisePlan, working: PerformedSet[]): SetTarget[] {
  return plan.sets.map((t, i) => {
    const reps = i < working.length ? working[i].reps : t.range.lower;
    return { range: { ...t.range }, target: Math.min(Math.max(reps, t.range.lower), t.range.upper) };
  });
}

function resetTargets(plan: ExercisePlan, range: RepRange): SetTarget[] {
  return plan.sets.map(() => ({ range: { ...range }, target: range.lower }));
}

// Rule 2: performed on a different weight than planned.
// Plates define barbell / plate-loaded loads, so a logged weight they cannot make is kept as is
// instead of being snapped (possibly down). Other equipment learns the weight before progress().
function adoptActualWeight(plan: ExercisePlan, state: ProgressState, working: PerformedSet[]): ProgressResult | null {
  const logged = majorityWeight(working);
  const snapped = nearest(plan.equipment, logged);
  const type = plan.equipment.kind.type;
  const target = (type === "barbell" || type === "plateLoaded") && !sameWeight(snapped, logged) ? logged : snapped;
  if (sameWeight(target, plan.workingWeight)) return null;
  return {
    plan: { ...plan, workingWeight: target, sets: targets(plan, working) },
    state: { ...state, missStreak: 0 },
    reason: { kind: "adoptActualWeight", from: plan.workingWeight, to: target },
  };
}

// Rule 3: a set below the range.
function registerMiss(
  plan: ExercisePlan,
  state: ProgressState,
  working: PerformedSet[],
  range: RepRange,
): ProgressResult | null {
  if (!working.some((s) => s.reps < range.lower)) return null;
  const next: ProgressState = { ...state, missStreak: state.missStreak + 1 };
  if (next.missStreak < plan.rule.deloadAfterMisses) return { plan, state: next, reason: NONE };
  next.missStreak = 0;
  const lower = nextLoad(plan.equipment, plan.workingWeight, "down");
  if (lower === null) return { plan, state: next, reason: NONE };
  next.rangeExtended = false;
  return {
    plan: { ...plan, workingWeight: lower, sets: resetTargets(plan, plan.baseRange) },
    state: next,
    reason: { kind: "deload", from: plan.workingWeight, to: lower },
  };
}

// Rule 4: every set at the top of the range.
function advance(
  plan: ExercisePlan,
  state: ProgressState,
  working: PerformedSet[],
  range: RepRange,
): ProgressResult | null {
  if (!working.every((s) => s.reps >= range.upper)) return null;
  const next: ProgressState = { ...state, missStreak: 0 };
  const w = plan.workingWeight;
  const up = nextLoad(plan.equipment, w, "up");
  if (up === null && state.rangeExtended) return { plan, state: next, reason: NONE };
  const isBigStep = up !== null && w !== 0 && (up - w) / w > plan.rule.bigStepThreshold;
  if (up !== null && !(isBigStep && !state.rangeExtended)) {
    next.rangeExtended = false;
    return {
      plan: { ...plan, workingWeight: up, sets: resetTargets(plan, plan.baseRange) },
      state: next,
      reason: { kind: "increaseWeight", from: w, to: up },
    };
  }
  const upper = plan.baseRange.upper + plan.rule.bigStepRepExtension;
  const sets = plan.sets.map((t) => ({ ...t, range: { lower: t.range.lower, upper } }));
  next.rangeExtended = true;
  return {
    plan: { ...plan, sets },
    state: next,
    reason: { kind: "extendRange", to: sets[0]?.range ?? { lower: plan.baseRange.lower, upper } },
  };
}

// Rule 5: targets = what was done; the weakest set gets +1.
function raiseTargets(plan: ExercisePlan, state: ProgressState, working: PerformedSet[]): ProgressResult {
  const sets = targets(plan, working);
  let weakest = 0;
  for (let i = 1; i < sets.length; i++) if (sets[i].target < sets[weakest].target) weakest = i;
  if (sets.length > 0) sets[weakest].target = Math.min(sets[weakest].target + 1, sets[weakest].range.upper);
  return { plan: { ...plan, sets }, state: { ...state, missStreak: 0 }, reason: { kind: "raiseTargets" } };
}
