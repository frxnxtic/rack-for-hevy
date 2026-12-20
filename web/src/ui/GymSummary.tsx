import type { GymItem, Unit } from "../api";
import { describeSpec } from "../specText";
import { Link } from "./Shell";

export function GymSummary({ items, unit }: { items: GymItem[]; unit: Unit }) {
  if (items.length === 0) return null;
  return (
    <section class="gym-summary panel" aria-labelledby="gs-h">
      <div class="gs-head">
        <h2 id="gs-h">Your gym, as I guessed it</h2>
        <p class="small muted">From the weights you've logged. Wrong stack? Fix it in My gym, then come back — this preview updates.</p>
      </div>
      <ul role="list" class="gs-list">
        {items.map((g) => (
          <li key={g.id}>
            <div class="gs-name">{g.name}</div>
            <div class="small muted num">{describeSpec(g.spec, unit)}</div>
            {g.exercises.length > 0 && <div class="small faint">{g.exercises.map((e) => e.title).join(", ")}</div>}
          </li>
        ))}
      </ul>
      <p class="small"><Link href="/app/gym">Open My gym</Link></p>
    </section>
  );
}
