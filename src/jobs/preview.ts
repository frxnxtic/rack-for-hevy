import type { Env } from "../env";
import { RevokedError } from "../auth/tokens";
import { ApiError } from "../api/errors";
import { guessGym, observedWeights, type GuessedEquipment } from "../core/gymGuess";
import type { EquipmentSpec } from "../core/equipment";
import { withDefaultRange, withDefaultRangeApplied, type ExerciseChange } from "../core/hevyMap";
import { gramsToKg } from "../core/weight";
import { BudgetExhaustedError, budgetOf } from "../budget";
import { DbError, db } from "../db/dbCall";
import { LeaseBusyError, RoutineGoneError, withRoutineLease } from "../db/lease";
import {
  deleteWelcomeCacheStmt,
  disableOthersStmt,
  getChangeForWorkout,
  getChangesForWorkouts,
  getProgressStatesFor,
  putWelcomeCacheStmt,
  insertEquipmentStmt,
  listEquipment,
  setManagedStmt,
  upsertMappingStmt,
  welcomeSnapshot,
  type CacheRow,
  type EquipmentRow,
  type MappingRow,
} from "../db/repo";
import { HevyApiError, HevyClient } from "../hevy/client";
import type { HevyHistoryEntry, HevyRoutine, HevyWorkout } from "../hevy/types";
import { applyForRoutine, computeChanges, computeCtx, isMaterial, isTransient, loadComputeCtx, resume, type ComputeCtx } from "./processWorkout";

const WORKOUT_PAGES = 3;
const HISTORY_DAYS = 90;
/** Templates read concurrently (2 requests each); one D1 write per chunk keeps progress. */
const FETCH_CHUNK = 5;
/** Upper bound per welcome call even with budget left (wall time); the budget usually stops earlier. */
const TEMPLATES_PER_CALL = 20;
/**
 * Subrequests the ready part of the welcome needs after the cache is complete: guess batch,
 * gym re-read, progress states, cards, plus slack. Below that the call answers `reading`.
 */
const READY_COST = 6;
/** Turn on: at most this many routines that need Hevy requests per call (Ruling N)... */
export const ROUTINES_PER_TURN_ON = 2;
/**
 * ...and only while this many subrequests are left: lease, GET, range PUT + GET, card
 * re-read, states, last_workout_start, card, PUT, batch, lease release (11) + 1 slack.
 */
const TURN_ON_ROUTINE_COST = 12;

export type GymItem = GuessedEquipment & { exercises: { templateId: string; title: string }[] };
export type UnmanagedExercise = {
  position: number;
  templateId: string;
  title: string;
  why: "noEquipment" | "noRange" | "noWeight";
  /** For noRange: the change Turn on would make once the default range 8–12 is set; null if none. */
  changeWithDefaultRange: ExerciseChange | null;
};
export type WelcomeRoutine = {
  id: string;
  title: string;
  /** First-time users: true. Returning users (any managed_routines row): the routine's saved switch. */
  enabledByDefault: boolean;
  latestWorkout: { id: string; startTime: string } | null;
  /** A card for the latest workout already exists (Turn on ran): `changes` are the card's items. */
  alreadyApplied: boolean;
  changes: ExerciseChange[];
  unmanaged: UnmanagedExercise[];
};
export type Welcome = { status: "ready"; weightUnit: "kg" | "lbs"; equipment: GymItem[]; routines: WelcomeRoutine[] };
export type WelcomeReading = { status: "reading"; done: number; total: number };

export type TurnOnStatus = "applied" | "unchanged" | "no_workout" | "skipped" | "retry" | "failed";
export type TurnOnResult = { routineId: string; title: string; status: TurnOnStatus; changes: ExerciseChange[] };

const isWorking = (type: string): boolean => type === "normal" || type === "failure";

/** Last 30 workouts (3 pages of 10), newest per routine. */
async function latestWorkouts(client: HevyClient): Promise<Map<string, HevyWorkout>> {
  const best = new Map<string, HevyWorkout>();
  for (let page = 1; page <= WORKOUT_PAGES; page++) {
    const r = await client.getWorkouts(page);
    const items = Array.isArray(r.workouts) ? r.workouts : [];
    for (const w of items) {
      if (!w.routine_id) continue;
      const cur = best.get(w.routine_id);
      if (!cur || Date.parse(w.start_time) > Date.parse(cur.start_time)) best.set(w.routine_id, w);
    }
    if (items.length === 0 || !(Number(r.page_count) > page)) break;
  }
  return best;
}

/** Titles of the exercises of the routines, by template id (first title wins). */
function templateTitles(routines: HevyRoutine[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const r of routines) for (const ex of r.exercises) if (!titles.has(ex.exercise_template_id)) titles.set(ex.exercise_template_id, ex.title);
  return titles;
}

/**
 * Reads not-yet-cached templates (template + 90 days of history) into welcome_cache, one
 * chunk at a time, each chunk written to D1 before the next starts: a failure later in the
 * call keeps what was read. Stops when the budget (`left`) cannot pay for another chunk plus
 * `tail`, or after TEMPLATES_PER_CALL. Adds the rows it wrote to `cache`.
 */
async function fillCache(
  env: Env,
  userId: string,
  client: HevyClient,
  titles: Map<string, string>,
  missing: string[],
  cache: Map<string, CacheRow>,
  left: () => number,
  tail: number,
): Promise<void> {
  const since = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();
  const todo = missing.slice(0, TEMPLATES_PER_CALL);
  for (let i = 0; i < todo.length; ) {
    // A chunk of n costs 2n fetches + 1 write; the last chunk must also leave `tail`.
    let n = Math.min(FETCH_CHUNK, todo.length - i);
    const reserve = (k: number) => (i + k >= missing.length ? tail : 0);
    while (n > 0 && 2 * n + 1 + reserve(n) > left()) n--;
    if (n === 0) return;
    const rows = await Promise.all(
      todo.slice(i, i + n).map(async (templateId): Promise<CacheRow> => {
        try {
          const [template, history] = await Promise.all([client.getExerciseTemplate(templateId), client.getExerciseHistory(templateId, since)]);
          return { template_id: templateId, title: template.title ?? titles.get(templateId) ?? null, equipment: template.equipment as string | null, weights_json: JSON.stringify(observedWeights(history)) };
        } catch (e) {
          if (e instanceof HevyApiError && e.status === 404) return { template_id: templateId, title: titles.get(templateId) ?? null, equipment: null, weights_json: "[]" }; // deleted template
          throw e;
        }
      }),
    );
    await db(env.DB.batch(rows.map((r) => putWelcomeCacheStmt(env, userId, r))));
    for (const r of rows) cache.set(r.template_id, r);
    i += n;
  }
}

/**
 * Guesses the gym for the unmapped templates from the cache; INSERT OR IGNORE never overwrites
 * user edits. Returns whether anything was written.
 */
async function guessFromCache(env: Env, userId: string, unmapped: string[], cache: Map<string, CacheRow>, titles: Map<string, string>, unit: "kg" | "lbs"): Promise<boolean> {
  const inputs = unmapped.flatMap((templateId) => {
    const c = cache.get(templateId);
    if (!c || c.equipment === null) return [];
    const weights = JSON.parse(c.weights_json) as number[];
    const history = weights.map(
      (g): HevyHistoryEntry => ({
        workout_id: "", workout_title: "", workout_start_time: "", workout_end_time: "", exercise_template_id: templateId,
        weight_kg: gramsToKg(g), reps: 1, distance_meters: null, duration_seconds: null, rpe: null, custom_metric: null, set_type: "normal",
      }),
    );
    return [{ templateId, template: { id: templateId, title: c.title ?? templateId, type: "", primary_muscle_group: "", secondary_muscle_groups: [], equipment: c.equipment, is_custom: false, thumbnail_url: null }, history }];
  });
  const stmts: D1PreparedStatement[] = [];
  for (const g of guessGym(inputs, unit)) {
    // Ids are global in D1: namespace the guessed ids by user.
    const id = `${userId}:${g.id}`;
    stmts.push(insertEquipmentStmt(env, userId, id, g.name, JSON.stringify(g.spec), true));
    for (const t of g.templateIds) {
      stmts.push(upsertMappingStmt(env, userId, t, id, titles.get(t) ?? null, true), deleteWelcomeCacheStmt(env, userId, t));
    }
  }
  if (stmts.length > 0) await db(env.DB.batch(stmts));
  return stmts.length > 0;
}

/** The saved gym in the shape of the guess, plus exercise titles. */
export async function loadGym(env: Env, userId: string): Promise<GymItem[]> {
  return gymItems(await db(listEquipment(env, userId)));
}

function gymItems({ equipment, mappings }: { equipment: EquipmentRow[]; mappings: MappingRow[] }): GymItem[] {
  return equipment.map((e) => {
    const own = mappings.filter((m) => m.equipment_id === e.id);
    return {
      id: e.id,
      name: e.name,
      spec: JSON.parse(e.spec_json) as EquipmentSpec,
      templateIds: own.map((m) => m.exercise_template_id),
      exercises: own.map((m) => ({ templateId: m.exercise_template_id, title: m.title ?? m.exercise_template_id })),
    };
  });
}

/** Why Rack cannot manage this exercise, or null when it can. */
function whyUnmanaged(ex: HevyRoutine["exercises"][number], mapped: boolean): UnmanagedExercise["why"] | null {
  if (!mapped) return "noEquipment";
  const working = ex.sets.filter((s) => isWorking(s.type));
  if (!working.some((s) => s.weight_kg !== null)) return "noWeight";
  if (working.some((s) => s.rep_range?.start == null || s.rep_range?.end == null)) return "noRange";
  return null;
}

/** Unmanaged exercises of a routine (without the default-range preview). */
export function unmanagedOf(routine: HevyRoutine, mappedTemplates: Set<string>): Omit<UnmanagedExercise, "changeWithDefaultRange">[] {
  const out: Omit<UnmanagedExercise, "changeWithDefaultRange">[] = [];
  routine.exercises.forEach((ex, position) => {
    const why = whyUnmanaged(ex, mappedTemplates.has(ex.exercise_template_id));
    if (why) out.push({ position, templateId: ex.exercise_template_id, title: ex.title, why });
  });
  return out;
}

/** exercise_template_id -> spec_json and equipment id of the saved gym (what computeChanges reads). */
function specByTemplate(gym: { equipment: EquipmentRow[]; mappings: MappingRow[] }): { specs: Map<string, string>; ids: Map<string, string> } {
  const spec = new Map(gym.equipment.map((e) => [e.id, e.spec_json]));
  const specs = new Map<string, string>();
  const ids = new Map<string, string>();
  for (const m of gym.mappings) {
    const s = spec.get(m.equipment_id);
    if (s === undefined) continue;
    specs.set(m.exercise_template_id, s);
    ids.set(m.exercise_template_id, m.equipment_id);
  }
  return { specs, ids };
}

/**
 * «Here's what I'd do», resumable. Each call reads routines and workouts, then as many
 * not-yet-cached templates as the invocation's subrequest budget allows (Ruling N); `reading`
 * until all are cached, then the gym is guessed from the cache and saved (only for templates
 * without equipment; user edits are never overwritten). D1 reads are batched: one snapshot,
 * one progress-state query and one card query for all routines. Nothing is written to Hevy;
 * no change, progress or managed rows are created.
 */
export async function buildWelcome(env: Env, userId: string): Promise<Welcome | WelcomeReading> {
  const budget = budgetOf(env);
  const left = () => budget?.remaining() ?? Infinity;
  const client = new HevyClient(env, userId);
  const routines = await client.getRoutines();
  const latest = await latestWorkouts(client);

  const titles = templateTitles(routines);
  const snap = await db(welcomeSnapshot(env, userId));
  const unit = snap.unit;
  let gym = { equipment: snap.equipment, mappings: snap.mappings };
  let mapped = new Set(gym.mappings.map((m) => m.exercise_template_id));
  const unmapped = [...titles.keys()].filter((t) => !mapped.has(t));
  if (unmapped.length > 0) {
    const cache = snap.cache;
    const reading = (): WelcomeReading => ({ status: "reading", done: unmapped.filter((t) => cache.has(t)).length, total: unmapped.length });
    const missing = unmapped.filter((t) => !cache.has(t));
    try {
      if (missing.length > 0) await fillCache(env, userId, client, titles, missing, cache, left, READY_COST);
    } catch (e) {
      if (e instanceof BudgetExhaustedError) return reading();
      throw e;
    }
    // Not all read yet, or no budget left for the rest of this call: the client calls again.
    if (unmapped.some((t) => !cache.has(t)) || left() < READY_COST) return reading();
    if (await guessFromCache(env, userId, unmapped, cache, titles, unit)) {
      gym = await db(listEquipment(env, userId));
      mapped = new Set(gym.mappings.map((m) => m.exercise_template_id));
    }
  }

  const byTemplate = specByTemplate(gym);
  const ctx = computeCtx(unit, byTemplate.specs, byTemplate.ids);
  const withWorkout = routines.filter((r) => latest.has(r.id));
  const cards = await db(getChangesForWorkouts(env, userId, withWorkout.map((r) => latest.get(r.id)!.id)));
  const states = await db(getProgressStatesFor(env, userId, withWorkout.map((r) => r.id)));
  // First-time users get every routine pre-checked; returning users see what they chose before.
  const managed = new Map(snap.managed.map((m) => [m.routine_id, m.enabled === 1]));
  const firstTime = snap.managed.length === 0;

  const out: WelcomeRoutine[] = [];
  for (const r of routines) {
    const w = latest.get(r.id);
    const card = w ? (cards.get(w.id) ?? null) : null;
    const alreadyApplied = card !== null && card.applied_at !== null;
    const st = states.get(r.id) ?? new Map();
    let changes: ExerciseChange[] = [];
    if (alreadyApplied) changes = JSON.parse(card!.items_json) as ExerciseChange[];
    else if (w) changes = computeChanges(ctx, r, w, st);

    const base = unmanagedOf(r, mapped);
    // What Turn on would do for exercises that only lack a range: same helper as the PUT uses.
    const rangePositions = base.filter((u) => u.why === "noRange").map((u) => u.position);
    let withRange: ExerciseChange[] = [];
    if (w && !alreadyApplied && rangePositions.length > 0) {
      const applied = withDefaultRangeApplied(r, rangePositions);
      if (applied.touched) withRange = computeChanges(ctx, applied.routine, w, st);
    }
    out.push({
      id: r.id,
      title: r.title,
      enabledByDefault: firstTime || managed.get(r.id) === true,
      latestWorkout: w ? { id: w.id, startTime: w.start_time } : null,
      alreadyApplied,
      changes,
      unmanaged: base.map((u) => ({ ...u, changeWithDefaultRange: u.why === "noRange" ? (withRange.find((c) => c.position === u.position) ?? null) : null })),
    });
  }
  return { status: "ready", weightUnit: unit, equipment: gymItems(gym), routines: out };
}

export type TurnOnInput = { routineIds: string[]; defaultRangeFor: { routineId: string; position: number }[]; settled?: string[] };

/**
 * Turn on. The managed rows are written first (the webhook path and applyForRoutine both need
 * them), then each chosen routine is handled on its own under its lease: a retryable failure of
 * one routine is reported as `retry` and does not stop the others. Default ranges are written
 * with one extra PUT before the progression is computed, so the rule sees 8–12 from the start.
 */
export async function turnOn(env: Env, userId: string, input: TurnOnInput): Promise<TurnOnResult[]> {
  const client = new HevyClient(env, userId);
  const all = new Map((await client.getRoutines()).map((r) => [r.id, r]));
  const chosen = [...new Set(input.routineIds)];
  for (const id of chosen) if (!all.has(id)) throw new ApiError(404, "not_found");

  // I3: `routineIds` is every routine left switched on on the Welcome screen, which pre-checks
  // what the user enabled before. A routine missing from it was switched off on this screen.
  await db(env.DB.batch([...chosen.map((id) => setManagedStmt(env, userId, id, true, all.get(id)!.title)), disableOthersStmt(env, userId, chosen)]));
  if (chosen.length === 0) return [];
  const latest = await latestWorkouts(client);

  const settled = new Set(input.settled ?? []);
  const open = chosen.filter((id) => !settled.has(id));
  // Batched reads for all routines of this call: one query for the cards, one for unit + gym.
  const cards = await db(getChangesForWorkouts(env, userId, open.flatMap((id) => (latest.has(id) ? [latest.get(id)!.id] : []))));
  let ctx: ComputeCtx | null = null;
  const budget = budgetOf(env);
  const left = () => budget?.remaining() ?? Infinity;

  const results: TurnOnResult[] = [];
  let hevyRoutines = 0; // routines that cost Hevy requests in this call
  for (const id of chosen) {
    if (settled.has(id)) continue; // the client already has a final answer for it
    const title = all.get(id)!.title;
    const positions = input.defaultRangeFor.filter((d) => d.routineId === id).map((d) => d.position);
    const workout = latest.get(id);
    try {
      // Free answers that need no Hevy request: nothing to do, or the workout's card is already applied.
      // A default range that is already in place needs no PUT, so such a routine takes the free path too.
      const needsRangePut = positions.length > 0 && withDefaultRange(all.get(id)!, positions) !== null;
      if (!needsRangePut) {
        if (!workout) {
          results.push({ routineId: id, title, status: "no_workout", changes: [] });
          continue;
        }
        const card = cards.get(workout.id);
        if (card && card.applied_at !== null) {
          const changes = JSON.parse(card.items_json) as ExerciseChange[];
          results.push({ routineId: id, title, status: changes.some(isMaterial) ? "applied" : "unchanged", changes });
          continue;
        }
      }
      if (hevyRoutines < ROUTINES_PER_TURN_ON && left() >= TURN_ON_ROUTINE_COST + (ctx ? 0 : 1)) ctx ??= await loadComputeCtx(env, userId);
      else {
        results.push({ routineId: id, title, status: "retry", changes: [] });
        continue;
      }
      hevyRoutines++;
      const c = ctx;
      const r = await withRoutineLease(env, userId, id, () => turnOnRoutine(env, userId, client, id, positions, workout, c));
      results.push({ routineId: id, title, ...r });
    } catch (e) {
      if (e instanceof RevokedError) throw e;
      let status: TurnOnStatus = "failed";
      if (e instanceof RoutineGoneError || (e instanceof HevyApiError && e.status === 404)) status = "skipped";
      else if (e instanceof LeaseBusyError || e instanceof DbError || isTransient(e)) status = "retry";
      else console.error(`turnOn failed: ${e instanceof Error ? e.name : typeof e}`);
      results.push({ routineId: id, title, status, changes: [] });
    }
  }
  return results;
}

async function turnOnRoutine(
  env: Env,
  userId: string,
  client: HevyClient,
  routineId: string,
  rangePositions: number[],
  workout: HevyWorkout | undefined,
  ctx: ComputeCtx,
): Promise<{ status: TurnOnStatus; changes: ExerciseChange[] }> {
  let routine = await client.getRoutine(routineId);
  const body = rangePositions.length > 0 ? withDefaultRange(routine, rangePositions) : null;
  if (body) {
    await client.putRoutine(routineId, body);
    routine = await client.getRoutine(routineId);
  }
  if (!workout) return { status: "no_workout", changes: [] };

  const card = await db(getChangeForWorkout(env, userId, workout.id));
  if (card) {
    // Turn-on repeated, or the webhook got there first: never recompute, finish what the card says.
    const r = await resume(env, userId, workout.id, card, client);
    const changes = JSON.parse(card.items_json) as ExerciseChange[];
    if (r === "skipped") return { status: "skipped", changes: [] };
    return { status: changes.some(isMaterial) ? "applied" : "unchanged", changes };
  }
  const changes = await applyForRoutine(env, userId, routine, workout, "turnOn", client, ctx);
  return { status: changes.some(isMaterial) ? "applied" : "unchanged", changes };
}
