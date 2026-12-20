import type { ExerciseChange } from "../../src/core/hevyMap";
import { explain } from "../../src/core/explain";
import { RACK_PREFIX } from "../../src/core/hevyMap";
import { formatWeight, kgToGrams, lbToGrams } from "../../src/core/weight";
import type { Unit } from "./api";

const GRAMS_PER_LB = 453.59237;
export const w = (g: number, unit: Unit) => formatWeight(g, unit);

/** Value in the user's unit, for an input field. */
export const toUnit = (g: number, unit: Unit) => (unit === "kg" ? +(g / 1000).toFixed(2) : +(g / GRAMS_PER_LB).toFixed(1));
export const fromUnit = (v: number, unit: Unit) => (unit === "kg" ? kgToGrams(v) : lbToGrams(v));

export const isMaterial = (c: ExerciseChange) => c.reason.kind !== "none";

/** Human reason line, without the "Rack · " prefix. */
export function reasonText(c: ExerciseChange, unit: Unit): string {
  if (c.reason.kind === "none") {
    const m = c.stateAfter.missStreak;
    return m > 0 ? `Missed the bottom of the range (${m} of 2). Holding ${w(c.after.weightGrams, unit)}.` : `Holding ${w(c.after.weightGrams, unit)} — targets not closed yet.`;
  }
  return explain(c, unit).replace(RACK_PREFIX, "");
}

export function headline(c: ExerciseChange, unit: Unit): { from: string; to: string } | null {
  if (c.before.weightGrams !== c.after.weightGrams) return { from: w(c.before.weightGrams, unit), to: w(c.after.weightGrams, unit) };
  if (c.before.range.lower !== c.after.range.lower || c.before.range.upper !== c.after.range.upper)
    return { from: `${c.before.range.lower}–${c.before.range.upper}`, to: `${c.after.range.lower}–${c.after.range.upper}` };
  if (c.reason.kind === "raiseTargets") return { from: "", to: `${c.targets.join("/")} reps` };
  return null;
}

/** ISO string (Hevy times) or epoch milliseconds (Rack's own times). */
export function shortDate(when: string | number): string {
  const d = new Date(when);
  return d.toLocaleDateString("en", { weekday: "short", month: "short", day: "numeric" });
}
