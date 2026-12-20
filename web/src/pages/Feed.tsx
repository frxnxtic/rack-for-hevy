import { useEffect, useState } from "preact/hooks";
import { api, errorText, type Card, type Unit } from "../api";
import { ChangeRow } from "../ui/ChangeRow";
import { AppShell, Link } from "../ui/Shell";
import { isMaterial, shortDate } from "../format";

function CardView({ card, unit, onUndone }: { card: Card; unit: Unit; onUndone: () => void }) {
  const [state, setState] = useState<"idle" | "busy" | "error">("idle");
  const [msg, setMsg] = useState<string | null>(null);
  const material = card.items.filter(isMaterial);
  const quiet = card.items.filter((c) => !isMaterial(c));
  const undone = card.undoneAt !== null;

  const undo = async () => {
    setState("busy");
    setMsg(null);
    try {
      const r = await api.undo(card.id);
      const manual = r.skipped.filter((s) => s.reason === "manual").length;
      const sup = r.skipped.filter((s) => s.reason === "superseded").length;
      const parts = [`Restored ${r.restored} exercise${r.restored === 1 ? "" : "s"} in Hevy.`];
      if (manual) parts.push(`${manual} left alone because you edited them yourself.`);
      if (sup) parts.push(`${sup} already moved on with a newer workout.`);
      setMsg(parts.join(" "));
      setState("idle");
      onUndone();
    } catch (e) {
      setMsg(errorText(e));
      setState("error");
    }
  };

  return (
    <article class={undone ? "card is-undone" : "card"}>
      <header class="card-head">
        <div>
          <h2>{card.routineTitle ?? "Routine"}</h2>
          <p class="small muted">{shortDate(card.createdAt)}{undone && ` · undone ${shortDate(card.undoneAt!)}`}</p>
        </div>
        {!undone && (
          <button class="btn ghost sm" disabled={!card.undoable || state === "busy"} onClick={undo} title={card.undoable ? "Put the routine back as it was" : "A newer workout already changed these exercises"}>
            {state === "busy" ? "Undoing…" : "Undo"}
          </button>
        )}
      </header>
      {material.length > 0 && (
        <ul class="changes" role="list">
          {material.map((c) => (
            <ChangeRow key={c.position} c={c} unit={unit} aside={!undone && c.supersededAt ? <span class="tag small">replaced</span> : undefined} />
          ))}
        </ul>
      )}
      {quiet.length > 0 && <ul class="changes quiet" role="list">{quiet.map((c) => <ChangeRow key={c.position} c={c} unit={unit} quiet />)}</ul>}
      {msg && <p class={state === "error" ? "notice error" : "notice"} role="status">{msg}</p>}
    </article>
  );
}

export function Feed() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [unit, setUnit] = useState<Unit>("kg");
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const [me, page] = await Promise.all([api.me(), api.changes()]);
      setUnit(me.weightUnit);
      setCards(page.changes);
      setCursor(page.nextCursor);
    } catch (e) { setError(errorText(e)); }
  };
  const loadMore = async () => {
    setMore(true);
    try {
      const page = await api.changes(cursor);
      setCards([...(cards ?? []), ...page.changes]);
      setCursor(page.nextCursor);
    } catch (e) { setError(errorText(e)); } finally { setMore(false); }
  };
  useEffect(() => { load(); }, []);

  return (
    <AppShell>
      <h1 class="page-h">Changes</h1>
      {error && <div class="notice error" role="alert">{error} <button class="link-btn" onClick={load}>Try again</button></div>}
      {!cards && !error && <div class="skeleton" aria-busy="true" aria-label="Loading changes"><div /><div /></div>}
      {cards && cards.length === 0 && (
        <div class="empty stack" style={{ "--gap": "10px" }}>
          <h2>Nothing yet.</h2>
          <p class="muted">Save a workout in Hevy from a routine Rack manages. Its changes appear here within seconds, each with an Undo.</p>
          <p class="small"><Link href="/app/welcome">See what Rack would change now</Link></p>
        </div>
      )}
      {cards && cards.length > 0 && (
        <div class="stack" style={{ "--gap": "14px" }}>
          {cards.map((c) => <CardView key={c.id} card={c} unit={unit} onUndone={load} />)}
          {cursor && <button class="btn ghost block" disabled={more} onClick={loadMore}>{more ? "Loading…" : "Older changes"}</button>}
        </div>
      )}
    </AppShell>
  );
}
