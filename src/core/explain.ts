import type { ExerciseChange } from "./hevyMap";
import { RACK_PREFIX } from "./hevyMap";
import { formatWeight } from "./weight";

/** Text of the Rack note for a change; an empty string when nothing changed. */
export function explain(change: ExerciseChange, unit: "kg" | "lbs"): string {
  const r = change.reason;
  const w = (g: number) => formatWeight(g, unit);
  switch (r.kind) {
    case "increaseWeight":
      return `${RACK_PREFIX}${w(r.to)} next: ${change.targets.length}×${change.before.range.upper} closed at ${w(r.from)}.`;
    case "raiseTargets":
      return `${RACK_PREFIX}Targets ${change.targets.join("/")} at ${w(change.after.weightGrams)}.`;
    case "deload":
      return `${RACK_PREFIX}${w(r.to)}: two sessions below ${change.before.range.lower} reps.`;
    case "extendRange":
      return `${RACK_PREFIX}Range ${r.to.lower}–${r.to.upper} before the next jump.`;
    case "adoptActualWeight":
      return `${RACK_PREFIX}${w(r.to)}: you lifted it last time.`;
    case "none":
      return "";
  }
}
