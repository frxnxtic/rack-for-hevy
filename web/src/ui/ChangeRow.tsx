import type { ExerciseChange } from "../../../src/core/hevyMap";
import type { Unit } from "../api";
import { headline, reasonText } from "../format";

export function ChangeRow({ c, unit, quiet, aside }: { c: ExerciseChange; unit: Unit; quiet?: boolean; aside?: preact.ComponentChildren }) {
  const h = quiet ? null : headline(c, unit);
  const down = c.reason.kind === "deload";
  return (
    <li class={quiet ? "change is-quiet" : "change"}>
      <div class="change-top">
        <span class="change-title">{c.title}</span>
        <span class="change-right">
        {h && (
          <span class={down ? "delta wide num is-down" : "delta wide num"}>
            {h.from && <span class="delta-from">{h.from}</span>}
            {h.from && <svg class="delta-arrow" width="16" height="10" viewBox="0 0 16 10" aria-label="to"><path d="M1 5h13M10 1l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>}
            <span class="delta-to">{h.to}</span>
          </span>
        )}
        {aside}
        </span>
      </div>
      <p class="change-why small">{reasonText(c, unit)}</p>
    </li>
  );
}
