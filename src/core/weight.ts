/** Weight is always an integer number of grams. Floats exist only at input/output. */
export type Grams = number;

const GRAMS_PER_LB = 453.59237;
/** Exclusive upper bound: 10,000 kg. */
const MAX_GRAMS = 10_000_000;

function clamped(v: number, perUnit: number): Grams {
  if (!Number.isFinite(v)) return 0;
  return Math.round(Math.min(Math.max(v, 0), MAX_GRAMS / perUnit) * perUnit);
}

function checked(v: number, perUnit: number): Grams | null {
  if (!Number.isFinite(v) || v < 0) return null;
  const g = Math.round(v * perUnit);
  return g < MAX_GRAMS ? g : null;
}

/** Never throws: NaN/Infinity -> 0, negatives -> 0, anything above 10,000 kg -> 10,000 kg. */
export const kgToGrams = (kg: number): Grams => clamped(kg, 1000);
export const lbToGrams = (lb: number): Grams => clamped(lb, GRAMS_PER_LB);
/** Hevy stores kg as a float; a lb user's weight can drift by a gram on the round trip. */
export const WEIGHT_TOLERANCE_G = 1;
export const sameWeight = (a: Grams, b: Grams): boolean => Math.abs(a - b) <= WEIGHT_TOLERANCE_G;
export const gramsToKg = (g: Grams): number => g / 1000;

/** null for NaN, infinities, negatives and >= 10,000 kg. */
export const kgChecked = (kg: number): Grams | null => checked(kg, 1000);
export const lbChecked = (lb: number): Grams | null => checked(lb, GRAMS_PER_LB);

function trim(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)));
}

/** kg: up to 0.01, lbs: nearest 0.1; no trailing zeros ("52.5 kg", "45 lb"). */
export function formatWeight(g: Grams, unit: "kg" | "lbs"): string {
  return unit === "kg" ? `${trim(g / 1000, 2)} kg` : `${trim(g / GRAMS_PER_LB, 1)} lb`;
}
