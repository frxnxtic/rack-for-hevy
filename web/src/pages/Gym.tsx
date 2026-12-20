import { useEffect, useState } from "preact/hooks";
import type { EquipmentKind, EquipmentSpec, PlatePair } from "../../../src/core/equipment";
import { api, errorText, type GymItem, type Unit } from "../api";
import { fromUnit, toUnit } from "../format";
import { describeSpec, KIND_LABEL } from "../specText";
import { AppShell } from "../ui/Shell";

type Kind = EquipmentKind["type"];
const KINDS = Object.keys(KIND_LABEL) as Kind[];

/** Editable form state: numbers as typed, in the user's unit. */
type Draft = {
  name: string;
  type: Kind;
  weights: string;
  addOn: string;
  base: string;
  plates: { weight: string; pairs: string }[];
  perSide: boolean;
};

const list = (ws: number[], unit: Unit) => [...ws].sort((a, b) => a - b).map((g) => toUnit(g, unit)).join(", ");

function toDraft(item: GymItem | null, unit: Unit): Draft {
  const d: Draft = { name: item?.name ?? "", type: item?.spec.kind.type ?? "machineStack", weights: "", addOn: "", base: "", plates: [], perSide: true };
  if (!item) return d;
  const k = item.spec.kind;
  if (k.type === "machineStack") { d.weights = list(k.weights, unit); d.addOn = k.addOn ? String(toUnit(k.addOn, unit)) : ""; }
  if (k.type === "dumbbells" || k.type === "fixed") d.weights = list(k.weights, unit);
  if (k.type === "bodyweight") d.weights = list(k.addOns, unit);
  if (k.type === "barbell" || k.type === "plateLoaded") {
    d.base = String(toUnit(k.type === "barbell" ? k.bar : k.base, unit));
    d.plates = k.plates.map((p) => ({ weight: String(toUnit(p.weight, unit)), pairs: String(p.pairs) }));
    if (k.type === "plateLoaded") d.perSide = k.perSide;
  }
  return d;
}

class FormError extends Error {}

function num(s: string, what: string, allowZero = false): number {
  const v = Number(s.replace(",", ".").trim());
  if (!s.trim() || !Number.isFinite(v) || v < 0 || (v === 0 && !allowZero)) {
    throw new FormError(allowZero ? `${what}: enter 0 or more.` : `${what}: enter a number above 0.`);
  }
  return v;
}

function weights(s: string, unit: Unit, allowEmpty = false): number[] {
  const parts = s.split(/[\s,;]+/).filter(Boolean);
  if (!parts.length && !allowEmpty) throw new FormError("Add at least one weight.");
  const g = parts.map((p) => fromUnit(num(p, `“${p}”`), unit));
  return [...new Set(g)].sort((a, b) => a - b);
}

function toSpec(d: Draft, unit: Unit): EquipmentSpec {
  const plates = (): PlatePair[] => {
    if (!d.plates.length) throw new FormError("Add at least one plate size.");
    return d.plates.map((p) => {
      const pairs = Number(p.pairs);
      if (!Number.isInteger(pairs) || pairs < 0 || pairs > 20) throw new FormError("Pairs must be a whole number from 0 to 20.");
      return { weight: fromUnit(num(p.weight, "Plate"), unit), pairs };
    });
  };
  switch (d.type) {
    case "machineStack": return { kind: { type: "machineStack", weights: weights(d.weights, unit), ...(d.addOn.trim() ? { addOn: fromUnit(num(d.addOn, "Add-on"), unit) } : {}) } };
    case "dumbbells": return { kind: { type: "dumbbells", weights: weights(d.weights, unit) } };
    case "fixed": return { kind: { type: "fixed", weights: weights(d.weights, unit) } };
    case "bodyweight": return { kind: { type: "bodyweight", addOns: weights(d.weights, unit, true) } };
    case "barbell": return { kind: { type: "barbell", bar: fromUnit(num(d.base, "Bar"), unit), plates: plates() } };
    case "plateLoaded": return { kind: { type: "plateLoaded", base: fromUnit(num(d.base, "Empty machine", true), unit), plates: plates(), perSide: d.perSide } };
  }
}

function Editor({ item, unit, all, onDone, onCancel }: { item: GymItem | null; unit: Unit; all: GymItem[]; onDone: () => void; onCancel: () => void }) {
  const [d, setD] = useState<Draft>(() => toDraft(item, unit));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const set = (patch: Partial<Draft>) => setD({ ...d, ...patch });
  const ul = unit === "kg" ? "kg" : "lb";
  const plateKind = d.type === "barbell" || d.type === "plateLoaded";

  const save = async (e: Event) => {
    e.preventDefault();
    setErr(null);
    let spec: EquipmentSpec;
    try {
      if (!d.name.trim()) throw new FormError("Give it a name, like “Cable stack” or “Dumbbell rack”.");
      spec = toSpec(d, unit);
    } catch (x) {
      setErr(x instanceof FormError ? x.message : "Check the numbers.");
      return;
    }
    setBusy(true);
    try {
      if (item) await api.saveEquipment(item.id, d.name.trim(), spec);
      else await api.addEquipment(d.name.trim(), spec);
      onDone();
    } catch (x) { setErr(errorText(x)); } finally { setBusy(false); }
  };

  const remove = async () => {
    if (!item) return;
    setBusy(true);
    try { await api.deleteEquipment(item.id); onDone(); } catch (x) { setErr(errorText(x)); setBusy(false); }
  };

  const move = async (templateId: string, title: string, to: string) => {
    setBusy(true);
    try { await api.mapExercise(templateId, to, title); onDone(); } catch (x) { setErr(errorText(x)); setBusy(false); }
  };

  return (
    <form class="editor stack" style={{ "--gap": "16px" }} onSubmit={save} noValidate>
      <div class="field">
        <label for="eq-name">Name</label>
        <input id="eq-name" class="input" value={d.name} onInput={(e) => set({ name: (e.target as HTMLInputElement).value })} maxLength={60} autoComplete="off" />
      </div>
      <div class="field">
        <label for="eq-type">Type</label>
        <select id="eq-type" class="input" value={d.type} onChange={(e) => set({ type: (e.target as HTMLSelectElement).value as Kind })}>
          {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
        </select>
      </div>

      {!plateKind && (
        <div class="field">
          <label for="eq-w">{d.type === "bodyweight" ? `Add-on weights, ${ul} (optional)` : `Every weight it can make, ${ul}`}</label>
          <textarea id="eq-w" class="input area num" rows={3} value={d.weights} onInput={(e) => set({ weights: (e.target as HTMLTextAreaElement).value })} placeholder={d.type === "machineStack" ? "5, 10, 15, 20, 25 …" : "2.5, 5, 7.5, 10 …"} inputMode="decimal" />
          <span class="small faint">Separate with commas. Rack only ever suggests weights from this list.</span>
        </div>
      )}
      {d.type === "machineStack" && (
        <div class="field">
          <label for="eq-add">Add-on plate, {ul} (optional)</label>
          <input id="eq-add" class="input num" value={d.addOn} onInput={(e) => set({ addOn: (e.target as HTMLInputElement).value })} inputMode="decimal" placeholder="e.g. 2.5" />
        </div>
      )}

      {plateKind && (
        <>
          <div class="field">
            <label for="eq-base">{d.type === "barbell" ? `Bar, ${ul}` : `Empty machine, ${ul}`}</label>
            <input id="eq-base" class="input num" value={d.base} onInput={(e) => set({ base: (e.target as HTMLInputElement).value })} inputMode="decimal" />
          </div>
          <fieldset class="plates">
            <legend class="small muted">Plates you have</legend>
            {d.plates.map((p, i) => (
              <div class="plate-row" key={i}>
                <input class="input num" aria-label={`Plate ${i + 1} weight, ${ul}`} value={p.weight} inputMode="decimal"
                  onInput={(e) => { const ps = [...d.plates]; ps[i] = { ...p, weight: (e.target as HTMLInputElement).value }; set({ plates: ps }); }} />
                <span class="faint small">{ul} ×</span>
                <input class="input num pairs" aria-label={`Plate ${i + 1} pairs`} value={p.pairs} inputMode="numeric"
                  onInput={(e) => { const ps = [...d.plates]; ps[i] = { ...p, pairs: (e.target as HTMLInputElement).value }; set({ plates: ps }); }} />
                <span class="faint small">pairs</span>
                <button type="button" class="icon-btn" aria-label={`Remove plate ${i + 1}`} onClick={() => set({ plates: d.plates.filter((_, j) => j !== i) })}>
                  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
                </button>
              </div>
            ))}
            <button type="button" class="link-btn" onClick={() => set({ plates: [...d.plates, { weight: "", pairs: "2" }] })}>Add plate size</button>
          </fieldset>
          {d.type === "plateLoaded" && (
            <label class="check">
              <input type="checkbox" checked={d.perSide} onChange={(e) => set({ perSide: (e.target as HTMLInputElement).checked })} />
              <span>Logged per side in Hevy</span>
            </label>
          )}
        </>
      )}

      {item && item.exercises.length > 0 && (
        <div class="field">
          <span class="small muted">Exercises on this equipment</span>
          <ul class="ex-list" role="list">
            {item.exercises.map((ex) => (
              <li key={ex.templateId}>
                <span>{ex.title}</span>
                {all.length > 1 && (
                  <select class="input slim" aria-label={`Move ${ex.title} to other equipment`} value={item.id} disabled={busy}
                    onChange={(e) => move(ex.templateId, ex.title, (e.target as HTMLSelectElement).value)}>
                    {all.map((g) => <option key={g.id} value={g.id}>{g.id === item.id ? "Keep here" : `Move to ${g.name}`}</option>)}
                  </select>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {err && <p class="notice error" role="alert">{err}</p>}

      <div class="editor-actions">
        <button class="btn" type="submit" disabled={busy}>{busy ? "Saving…" : item ? "Save" : "Add equipment"}</button>
        <button class="btn ghost" type="button" onClick={onCancel} disabled={busy}>Cancel</button>
        {item && !confirmDelete && <button type="button" class="link-btn push" onClick={() => setConfirmDelete(true)}>Delete</button>}
        {item && confirmDelete && (
          <span class="push confirm small">
            Its exercises become unmanaged.{" "}
            <button type="button" class="btn danger sm" onClick={remove} disabled={busy}>Delete</button>
          </span>
        )}
      </div>
    </form>
  );
}

export function Gym() {
  const [items, setItems] = useState<GymItem[] | null>(null);
  const [unit, setUnit] = useState<Unit>("kg");
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const [me, eq] = await Promise.all([api.me(), api.equipment()]);
      setUnit(me.weightUnit);
      setItems(eq.equipment);
    } catch (e) { setError(errorText(e)); }
  };
  useEffect(() => { load(); }, []);
  const done = () => { setOpen(null); load(); };

  return (
    <AppShell>
      <div class="page-head">
        <h1 class="page-h">My gym</h1>
        {open !== "new" && <button class="btn ghost sm" onClick={() => setOpen("new")}>Add equipment</button>}
      </div>
      <p class="muted">Rack only suggests weights your equipment can actually make. One machine can serve several exercises.</p>
      {error && <div class="notice error" role="alert">{error} <button class="link-btn" onClick={load}>Try again</button></div>}
      {!items && !error && <div class="skeleton" aria-busy="true" aria-label="Loading equipment"><div /><div /><div /></div>}
      {open === "new" && items && (
        <section class="gear panel is-open"><Editor item={null} unit={unit} all={items} onDone={done} onCancel={() => setOpen(null)} /></section>
      )}
      {items && items.length === 0 && open !== "new" && (
        <p class="notice">No equipment yet. Open <a href="/app/welcome">the welcome screen</a> to have Rack guess it from your history, or add it by hand.</p>
      )}
      {items && items.length > 0 && (
        <ul class="gear-list" role="list">
          {items.map((g) => (
            <li key={g.id} class={open === g.id ? "gear panel is-open" : "gear panel"}>
              {open === g.id ? (
                <Editor item={g} unit={unit} all={items} onDone={done} onCancel={() => setOpen(null)} />
              ) : (
                <button class="gear-row" onClick={() => setOpen(g.id)} aria-expanded="false">
                  <span class="gear-main">
                    <span class="gear-name">{g.name}</span>
                    <span class="small muted num">{describeSpec(g.spec, unit)}</span>
                    <span class="small faint">{g.exercises.length ? g.exercises.map((e) => e.title).join(", ") : "No exercises yet"}</span>
                  </span>
                  <span class="gear-edit small">Edit</span>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </AppShell>
  );
}
