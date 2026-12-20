import type { EquipmentSpec, PlatePair } from "./equipment";
import { kgToGrams, lbToGrams, type Grams } from "./weight";
import type { HevyExerciseTemplate, HevyHistoryEntry } from "../hevy/types";

export type GuessedEquipment = { id: string; name: string; spec: EquipmentSpec; templateIds: string[] };

type Input = { templateId: string; template: HevyExerciseTemplate; history: HevyHistoryEntry[] };

const KG_PLATES = [25, 20, 15, 10, 5, 2.5, 1.25];
const LB_PLATES = [45, 35, 25, 10, 5, 2.5];

/** Distinct working-set weights (> 0), ascending. Working = normal/failure with reps > 0. */
function observedWeights(history: HevyHistoryEntry[]): Grams[] {
  const set = new Set<Grams>();
  for (const h of history) {
    if (h.set_type !== "normal" && h.set_type !== "failure") continue;
    if (!h.reps || h.reps <= 0) continue;
    if (!h.weight_kg || h.weight_kg <= 0) continue;
    const g = kgToGrams(h.weight_kg);
    if (g > 0) set.add(g);
  }
  return [...set].sort((a, b) => a - b);
}

/** Most common gap between consecutive weights; ties go to the smaller gap. */
function commonStep(sorted: Grams[]): Grams | null {
  const counts = new Map<Grams, number>();
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i] - sorted[i - 1];
    if (gap > 0) counts.set(gap, (counts.get(gap) ?? 0) + 1);
  }
  let best: Grams | null = null;
  let bestCount = 0;
  for (const [gap, n] of counts) {
    if (n > bestCount || (n === bestCount && best !== null && gap < best)) {
      best = gap;
      bestCount = n;
    }
  }
  return best;
}

/** Observed weights plus a regular ladder min + k*step; ladder points snap to observed weights within half a step. */
function ladder(observed: Grams[]): Grams[] {
  const step = commonStep(observed);
  if (observed.length < 2 || step === null) return observed;
  const min = observed[0];
  const max = observed[observed.length - 1];
  const used = new Set<Grams>();
  const out = new Set<Grams>();
  for (let k = 0; ; k++) {
    const point = min + k * step;
    let snap: Grams | null = null;
    for (const o of observed) {
      if (Math.abs(o - point) * 2 <= step && (snap === null || Math.abs(o - point) < Math.abs(snap - point))) snap = o;
    }
    if (snap !== null) used.add(snap);
    out.add(snap ?? point);
    if ((snap ?? point) >= max) break;
  }
  for (const o of observed) if (!used.has(o)) out.add(o);
  return [...out].sort((a, b) => a - b);
}

function plates(unit: "kg" | "lbs"): PlatePair[] {
  const conv = unit === "kg" ? kgToGrams : lbToGrams;
  return (unit === "kg" ? KG_PLATES : LB_PLATES).map((w) => ({ weight: conv(w), pairs: 4 }));
}

function union(lists: Grams[][]): Grams[] {
  return [...new Set(lists.flat())].sort((a, b) => a - b);
}

export function guessGym(input: Input[], unit: "kg" | "lbs"): GuessedEquipment[] {
  const out: GuessedEquipment[] = [];
  const byId = new Map<string, GuessedEquipment>();
  const add = (id: string, name: string, spec: EquipmentSpec, templateId: string) => {
    const existing = byId.get(id);
    if (existing) {
      existing.templateIds.push(templateId);
      return;
    }
    const eq = { id, name, spec, templateIds: [templateId] };
    byId.set(id, eq);
    out.push(eq);
  };

  // Group kinds that share one piece of equipment across exercises.
  const groups = new Map<string, Input[]>();
  const order: string[] = [];
  const push = (key: string, i: Input) => {
    if (!groups.has(key)) { groups.set(key, []); order.push(key); }
    groups.get(key)!.push(i);
  };
  for (const i of input) {
    const e = i.template.equipment;
    if (e === "machine") push(`machine:${i.templateId}`, i);
    else if (e === "dumbbell" || e === "kettlebell") push("dumbbells", i);
    else if (e === "barbell") push("barbell", i);
    else if (e === "plate") push("plate", i);
    else if (e === "none") push("bodyweight", i);
    else push(`fixed:${i.templateId}`, i);
  }

  let machineN = 0;
  const machineNames = new Map<string, string>();
  for (const key of order) {
    const items = groups.get(key)!;
    const observed = union(items.map((i) => observedWeights(i.history)));
    const ids = items.map((i) => i.templateId);
    const addAll = (id: string, name: string, spec: EquipmentSpec) => ids.forEach((t) => add(id, name, spec, t));
    if (key.startsWith("machine:")) {
      const weights = ladder(observed);
      const id = `machine-${weights.join("-")}`;
      let name = machineNames.get(id);
      if (!name) { name = `Cable / machine ${++machineN}`; machineNames.set(id, name); }
      addAll(id, name, { kind: { type: "machineStack", weights } });
    } else if (key === "dumbbells") {
      addAll("dumbbells", "Dumbbells", { kind: { type: "dumbbells", weights: ladder(observed) } });
    } else if (key === "barbell") {
      const bar = unit === "kg" ? kgToGrams(20) : lbToGrams(45);
      addAll(`barbell-${unit}`, "Barbell", { kind: { type: "barbell", bar, plates: plates(unit) } });
    } else if (key === "plate") {
      addAll(`plate-${unit}`, "Plate-loaded", { kind: { type: "plateLoaded", base: 0, plates: plates(unit), perSide: true } });
    } else if (key === "bodyweight") {
      addAll("bodyweight", "Bodyweight", { kind: { type: "bodyweight", addOns: observed } });
    } else {
      addAll(`fixed-${ids[0]}`, items[0].template.title, { kind: { type: "fixed", weights: observed } });
    }
  }
  return out;
}
