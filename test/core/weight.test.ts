import { describe, expect, it } from "vitest";
import {
  formatWeight,
  gramsToKg,
  kgChecked,
  kgToGrams,
  lbChecked,
  lbToGrams,
} from "../../src/core/weight";

describe("weight", () => {
  it("kg converts to grams", () => expect(kgToGrams(22.5)).toBe(22_500));
  it("lb converts to grams", () => expect(lbToGrams(10)).toBe(4_536));
  it("gramsToKg inverts kgToGrams", () => expect(gramsToKg(22_500)).toBe(22.5));
  it("lb round-trips for display", () => expect(formatWeight(lbToGrams(10), "lbs")).toBe("10 lb"));
  it("arithmetic on grams", () => {
    expect(kgToGrams(20) + kgToGrams(2.5) * 2).toBe(kgToGrams(25));
    expect(kgToGrams(59)).toBeLessThan(kgToGrams(66));
  });
  it("formats whole and fractional kg", () => {
    expect(formatWeight(kgToGrams(80), "kg")).toBe("80 kg");
    expect(formatWeight(kgToGrams(52.5), "kg")).toBe("52.5 kg");
    expect(formatWeight(kgToGrams(2.25), "kg")).toBe("2.25 kg");
  });
  it("formats lbs to nearest 0.1 without trailing zeros", () => {
    expect(formatWeight(lbToGrams(45), "lbs")).toBe("45 lb");
    expect(formatWeight(lbToGrams(22.5), "lbs")).toBe("22.5 lb");
  });

  it("checked constructors reject bad input", () => {
    for (const bad of [NaN, Infinity, -Infinity, -1, 1e300]) {
      expect(kgChecked(bad)).toBeNull();
      expect(lbChecked(bad)).toBeNull();
    }
    expect(kgChecked(10_000)).toBeNull();
    expect(kgChecked(9_999.9)).not.toBeNull();
    expect(lbChecked(22_047)).toBeNull(); // > 10,000 kg
    expect(lbChecked(22_046)).not.toBeNull();
    expect(kgChecked(0)).toBe(0);
    expect(kgChecked(22.5)).toBe(kgToGrams(22.5));
    expect(lbChecked(10)).toBe(lbToGrams(10));
  });

  it("unchecked constructors never produce non-finite values", () => {
    expect(kgToGrams(NaN)).toBe(0);
    expect(kgToGrams(Infinity)).toBe(0);
    expect(kgToGrams(1e300)).toBe(10_000_000);
    expect(lbToGrams(NaN)).toBe(0);
    expect(lbToGrams(-Infinity)).toBe(0);
    expect(lbToGrams(1e300)).toBe(10_000_000);
  });

  it("unchecked constructors clamp negatives", () => {
    expect(kgToGrams(-1e300)).toBe(0);
    expect(lbToGrams(-1e300)).toBe(0);
    expect(kgToGrams(-5)).toBe(0);
  });
});
