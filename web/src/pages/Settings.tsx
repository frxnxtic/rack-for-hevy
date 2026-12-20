import { useEffect, useState } from "preact/hooks";
import { api, errorText, type RoutineRow, type Unit } from "../api";
import { AppShell, Link } from "../ui/Shell";

export function Settings() {
  const [me, setMe] = useState<{ username: string; weightUnit: Unit } | null>(null);
  const [routines, setRoutines] = useState<RoutineRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const [m, r] = await Promise.all([api.me(), api.routines()]);
      setMe(m);
      setRoutines(r.routines);
    } catch (e) { setError(errorText(e)); }
  };
  useEffect(() => { load(); }, []);

  const toggle = async (r: RoutineRow, enabled: boolean) => {
    setPending(r.id);
    setRoutines((rs) => rs!.map((x) => (x.id === r.id ? { ...x, enabled } : x)));
    try { await api.setRoutine(r.id, enabled); }
    catch (e) {
      setRoutines((rs) => rs!.map((x) => (x.id === r.id ? { ...x, enabled: !enabled } : x)));
      setError(errorText(e));
    } finally { setPending(null); }
  };

  const disconnect = async () => {
    setLeaving(true);
    try { await api.disconnect(); location.assign("/?disconnected=1"); }
    catch (e) { setError(errorText(e)); setLeaving(false); }
  };

  return (
    <AppShell>
      <h1 class="page-h">Settings</h1>
      {error && <div class="notice error" role="alert">{error}</div>}

      <section class="set-block" aria-labelledby="acc-h">
        <h2 id="acc-h">Account</h2>
        <p class="muted">{me ? <>Connected as <strong class="text">{me.username}</strong> · weights in {me.weightUnit === "kg" ? "kilograms" : "pounds"} (from Hevy)</> : "Loading…"}</p>
      </section>

      <section class="set-block" aria-labelledby="rt-h">
        <h2 id="rt-h">Routines Rack manages</h2>
        <p class="small muted">A routine that's off is never touched. Turning one on takes effect from the next workout you save.</p>
        {!routines && !error && <div class="skeleton" aria-busy="true"><div /></div>}
        {routines && routines.length === 0 && <p class="notice">No routines in Hevy yet.</p>}
        {routines && routines.length > 0 && (
          <ul class="rt-list" role="list">
            {routines.map((r) => (
              <li key={r.id}>
                <span class="rt-main">
                  <span>{r.title}</span>
                  {r.unmanagedCount > 0 && <span class="small faint">{r.unmanagedCount} exercise{r.unmanagedCount === 1 ? "" : "s"} not managed — <Link href="/app/welcome">see which</Link></span>}
                </span>
                <label class="switch">
                  <input type="checkbox" checked={r.enabled} disabled={pending === r.id} aria-label={`Manage ${r.title}`} onChange={(e) => toggle(r, (e.target as HTMLInputElement).checked)} />
                  <span />
                </label>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section class="set-block danger-zone" aria-labelledby="dc-h">
        <h2 id="dc-h">Disconnect</h2>
        <p class="small muted">Deletes everything Rack stores about you — tokens, gym, history of changes — right away. Weights already written to your routines stay as they are.</p>
        {!confirm ? (
          <button class="btn ghost" onClick={() => setConfirm(true)}>Disconnect and delete my data</button>
        ) : (
          <div class="confirm-row">
            <button class="btn danger" onClick={disconnect} disabled={leaving}>{leaving ? "Deleting…" : "Yes, delete everything"}</button>
            <button class="btn ghost" onClick={() => setConfirm(false)} disabled={leaving}>Keep</button>
          </div>
        )}
      </section>
    </AppShell>
  );
}
