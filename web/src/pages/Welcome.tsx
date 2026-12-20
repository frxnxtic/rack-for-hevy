import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, errorText, type GymItem, type TurnOnResult, type Unit, type Welcome as W, type WelcomeRoutine } from "../api";
import { ChangeRow } from "../ui/ChangeRow";
import { Brand, Footer } from "../ui/Shell";
import { TickTrack } from "../ui/TickTrack";
import { GymSummary } from "../ui/GymSummary";
import { navigate } from "../main";
import { isMaterial, shortDate } from "../format";

type Ready = Extract<W, { status: "ready" }>;

function Reading({ done, total }: { done: number; total: number }) {
  const p = total ? done / total : 0;
  return (
    <section class="reading" aria-live="polite">
      <TickTrack progress={p} size={240} spinning={total === 0} label={`Read ${done} of ${total} exercises`}>
        <div class="reading-num wide num">{total ? `${done}` : "…"}</div>
        <div class="small muted num">{total ? `of ${total} exercises` : "starting"}</div>
      </TickTrack>
      <h1 class="reading-h">Reading your Hevy</h1>
      <p class="muted">Routines, your last 30 workouts and 90 days of history per exercise. This takes a few seconds per batch.</p>
    </section>
  );
}

const WHY: Record<string, string> = {
  noEquipment: "No equipment yet — pick one in My gym.",
  noRange: "No rep range in the routine.",
  noWeight: "No weight logged, so nothing to progress.",
};

function RoutineBlock({
  r, unit, on, setOn, ranges, toggleRange,
}: {
  r: WelcomeRoutine; unit: Unit; on: boolean; setOn: (v: boolean) => void;
  ranges: Set<number>; toggleRange: (pos: number) => void;
}) {
  const material = r.changes.filter(isMaterial);
  const quiet = r.changes.filter((c) => !isMaterial(c));
  return (
    <article class={on ? "routine" : "routine is-off"}>
      <header class="routine-head">
        <div>
          <h2>{r.title}</h2>
          <p class="small muted">
            {r.latestWorkout ? `Based on ${shortDate(r.latestWorkout.startTime)}` : "No workout logged with this routine yet"}
            {r.alreadyApplied && " · already applied"}
          </p>
        </div>
        <label class="switch" title={on ? "Rack manages this routine" : "Rack leaves this routine alone"}>
          <input type="checkbox" checked={on} onChange={(e) => setOn((e.target as HTMLInputElement).checked)} aria-label={`Manage ${r.title}`} />
          <span />
        </label>
      </header>

      {material.length > 0 && (
        <ul class="changes" role="list">
          {material.map((c) => <ChangeRow key={c.position} c={c} unit={unit} />)}
        </ul>
      )}
      {material.length === 0 && r.latestWorkout && <p class="small muted">Nothing to move yet: no exercise closed its targets last time.</p>}

      {quiet.length > 0 && (
        <ul class="changes quiet" role="list">
          {quiet.map((c) => <ChangeRow key={c.position} c={c} unit={unit} quiet />)}
        </ul>
      )}

      {r.unmanaged.length > 0 && (
        <div class="unmanaged">
          <h3 class="small muted">Not managed</h3>
          <ul role="list">
            {r.unmanaged.map((u) => (
              <li key={u.position}>
                <div class="um-row">
                  <span>{u.title}</span>
                  {u.why === "noRange" ? (
                    <label class="chip">
                      <input type="checkbox" checked={ranges.has(u.position)} onChange={() => toggleRange(u.position)} />
                      <span>Use 8–12</span>
                    </label>
                  ) : null}
                </div>
                <p class="small faint">{u.why === "noRange" && ranges.has(u.position) ? "Gets 8–12 on its working sets. Undo keeps the range." : WHY[u.why]}</p>
                {u.why === "noRange" && ranges.has(u.position) && u.changeWithDefaultRange && isMaterial(u.changeWithDefaultRange) && (
                  <ul class="changes" role="list"><ChangeRow c={u.changeWithDefaultRange} unit={unit} /></ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}

export function Welcome() {
  const [data, setData] = useState<W | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState<Record<string, boolean>>({});
  const [ranges, setRanges] = useState<Record<string, Set<number>>>({});
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<TurnOnResult[] | null>(null);
  const alive = useRef(true);

  const load = async () => {
    setError(null);
    try {
      for (;;) {
        const w = await api.welcome();
        if (!alive.current) return;
        setData(w);
        if (w.status === "ready") {
          setEnabled(Object.fromEntries(w.routines.map((r) => [r.id, r.enabledByDefault])));
          return;
        }
      }
    } catch (e) {
      if (alive.current) setError(errorText(e));
    }
  };

  useEffect(() => { load(); return () => { alive.current = false; }; }, []);

  const ready = data?.status === "ready" ? (data as Ready) : null;
  const chosen = useMemo(() => (ready ? ready.routines.filter((r) => enabled[r.id]).map((r) => r.id) : []), [ready, enabled]);

  const turnOn = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    const defaultRangeFor = chosen.flatMap((id) => [...(ranges[id] ?? [])].map((position) => ({ routineId: id, position })));
    const final = new Map<string, TurnOnResult>();
    try {
      for (let round = 0; round < 12; round++) {
        const { results } = await api.turnOn({ routineIds: chosen, defaultRangeFor, settled: [...final.keys()] });
        for (const r of results) if (r.status !== "retry") final.set(r.routineId, r);
        setResults([...final.values()]);
        if (results.every((r) => r.status !== "retry")) break;
        if (results.every((r) => r.status === "retry")) await new Promise((ok) => setTimeout(ok, 1500));
      }
      if (final.size < chosen.length) setError("Some routines are still busy in Hevy. Rack will pick them up with your next workout, or tap Turn on again.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (results && !busy && !error) {
    const applied = results.filter((r) => r.status === "applied");
    return (
      <div class="page">
        <header class="appbar"><Brand /></header>
        <main class="stack done-screen" style={{ "--gap": "20px" }}>
          <TickTrack progress={1} size={160} marker={0} label="Rack is on" />
          <h1>Rack is on.</h1>
          <p class="muted">
            {applied.length > 0
              ? `${applied.length} routine${applied.length === 1 ? "" : "s"} updated in Hevy. Open Hevy to see the new weights and the Rack note on each exercise.`
              : "Your routines are set. The next workout you save in Hevy updates them."}
          </p>
          <p class="muted">Try it: save a workout from one of these routines in Hevy. The change shows up here within seconds, with an Undo.</p>
          <button class="btn block" onClick={() => navigate("/app")}>See changes</button>
        </main>
        <Footer />
      </div>
    );
  }

  return (
    <div class="page">
      <header class="appbar"><Brand /></header>
      <main class="stack" style={{ "--gap": "28px" }}>
        {error && (
          <div class="notice error" role="alert">
            {error} {!ready && <button class="link-btn" onClick={load}>Try again</button>}
          </div>
        )}
        {!ready && !error && <Reading done={data?.status === "reading" ? data.done : 0} total={data?.status === "reading" ? data.total : 0} />}
        {ready && (
          <>
            <section class="stack" style={{ "--gap": "12px" }}>
              <h1>Here's what I'd do.</h1>
              <p class="muted lede">
                Based on your last workout per routine. Nothing has changed in Hevy yet: switch off what you don't want, then turn Rack on.
              </p>
            </section>

            {ready.routines.length === 0 && (
              <p class="notice">You have no routines in Hevy yet. Create one, log a workout with it, then come back here.</p>
            )}

            <div class="stack" style={{ "--gap": "16px" }}>
              {ready.routines.map((r) => (
                <RoutineBlock
                  key={r.id} r={r} unit={ready.weightUnit}
                  on={!!enabled[r.id]}
                  setOn={(v) => setEnabled({ ...enabled, [r.id]: v })}
                  ranges={ranges[r.id] ?? new Set()}
                  toggleRange={(pos) => {
                    const s = new Set(ranges[r.id] ?? []);
                    s.has(pos) ? s.delete(pos) : s.add(pos);
                    setRanges({ ...ranges, [r.id]: s });
                  }}
                />
              ))}
            </div>

            <GymSummary items={ready.equipment as GymItem[]} unit={ready.weightUnit} />

            <div class="sticky-cta">
              <button class="btn block" disabled={busy || chosen.length === 0} onClick={turnOn}>
                {busy ? `Writing to Hevy… ${results?.length ?? 0}/${chosen.length}` : chosen.length === 0 ? "Pick at least one routine" : `Turn on for ${chosen.length} routine${chosen.length === 1 ? "" : "s"}`}
              </button>
              <p class="small faint center">You can undo every change, and switch routines off later.</p>
            </div>
          </>
        )}
      </main>
      <Footer />
    </div>
  );
}
