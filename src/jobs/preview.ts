import type { Env } from "../env";
import { RevokedError } from "../auth/tokens";
import { ApiError } from "../api/errors";
import { guessGym, observedWeights, type GuessedEquipment } from "../core/gymGuess";
import type { EquipmentSpec } from "../core/equipment";
import { withDefaultRange, withDefaultRangeApplied, type ExerciseChange } from "../core/hevyMap";
import { gramsToKg } from "../core/weight";
import { DbError, db } from "../db/dbCall";
import { LeaseBusyError, RoutineGoneError, withRoutineLease } from "../db/lease";
import {
  deleteWelcomeCacheStmt,
  disableOthersStmt,
  getChangeForWorkout,
  getWelcomeCache,
  putWelcomeCacheStmt,
  getUser,
  insertEquipmentStmt,
  listEquipment,
  setManagedStmt,
  upsertMappingStmt,
} from "../db/repo";
import { HevyApiError, HevyClient } from "../hevy/client";
import type { HevyHistoryEntry, HevyRoutine, HevyWorkout } from "../hevy/types";
import { applyForRoutine, computeChanges, isMaterial, isTransient, resume } from "./processWorkout";

const WORKOUT_PAGES = 3;
const HISTORY_DAYS = 90;
const FETCH_CHUNK = 5;
/** Workers free plan: <= 50 subrequests per invocation. 20 templates x 2 reads + routines + workouts stays below. */
const TEMPLATES_PER_CALL = 20;
/** Turn on: each routine costs up to ~5 Hevy requests. */
export const ROUTINES_PER_TURN_ON = 4;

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
  enabledByDefault: true;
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

async function inChunks<T, R>(items: T[], fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += FETCH_CHUNK) out.push(...(await Promise.all(items.slice(i, i + FETCH_CHUNK).map(fn))));
  return out;
}

/** Titles of the exercises of the routines, by template id (first title wins). */
function templateTitles(routines: HevyRoutine[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const r of routines) for (const ex of r.exercises) if (!titles.has(ex.exercise_template_id)) titles.set(ex.exercise_template_id, ex.title);
  return titles;
}

/**
 * Reads up to TEMPLATES_PER_CALL not-yet-cached templates (template + 90 days of history) into
 * welcome_cache. Returns how many of `missing` are cached afterwards.
 */
async function fillCache(env: Env, userId: string, client: HevyClient, titles: Map<string, string>, missing: string[]): Promise<number> {
  const since = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();
  const rows = await inChunks(missing.slice(0, TEMPLATES_PER_CALL), async (templateId) => {
    try {
      const [template, history] = await Promise.all([client.getExerciseTemplate(templateId), client.getExerciseHistory(templateId, since)]);
      return { template_id: templateId, title: template.title ?? titles.get(templateId) ?? null, equipment: template.equipment as string | null, weights_json: JSON.stringify(observedWeights(history)) };
    } catch (e) {
      if (e instanceof HevyApiError && e.status === 404) return { template_id: templateId, title: titles.get(templateId) ?? null, equipment: null, weights_json: "[]" }; // deleted template
      throw e;
    }
  });
  if (rows.length > 0) await db(env.DB.batch(rows.map((r) => putWelcomeCacheStmt(env, userId, r))));
  return rows.length;
}

/** Guesses the gym for the unmapped templates from the cache; INSERT OR IGNORE never overwrites user edits. */
async function guessFromCache(env: Env, userId: string, unmapped: string[], cache: Awaited<ReturnType<typeof getWelcomeCache>>, titles: Map<string, string>, unit: "kg" | "lbs"): Promise<void> {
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
}

/** The saved gym in the shape of the guess, plus exercise titles. */
export async function loadGym(env: Env, userId: string): Promise<GymItem[]> {
  const { equipment, mappings } = await db(listEquipment(env, userId));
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

/**
 * «Here's what I'd do», resumable. Each call reads routines and workouts, then up to 20 templates
 * not cached yet; `reading` until all are cached, then the gym is guessed from the cache and saved
 * (only for templates without equipment; user edits are never overwritten). Nothing is written to
 * Hevy; no change, progress or managed rows are created.
 */
export async function buildWelcome(env: Env, userId: string): Promise<Welcome | WelcomeReading> {
  const client = new HevyClient(env, userId);
  const user = await db(getUser(env, userId));
  const unit = user?.weight_unit === "lbs" ? "lbs" : "kg";
  const routines = await client.getRoutines();
  const latest = await latestWorkouts(client);

  const titles = templateTitles(routines);
  let gym = await db(listEquipment(env, userId));
  let mapped = new Set(gym.mappings.map((m) => m.exercise_template_id));
  const unmapped = [...titles.keys()].filter((t) => !mapped.has(t));
  if (unmapped.length > 0) {
    const cache = await db(getWelcomeCache(env, userId));
    const missing = unmapped.filter((t) => !cache.has(t));
    if (missing.length > 0) await fillCache(env, userId, client, titles, missing);
    const after = missing.length > 0 ? await db(getWelcomeCache(env, userId)) : cache;
    const done = unmapped.filter((t) => after.has(t)).length;
    if (done < unmapped.length) return { status: "reading", done, total: unmapped.length };
    await guessFromCache(env, userId, unmapped, after, titles, unit);
    gym = await db(listEquipment(env, userId));
    mapped = new Set(gym.mappings.map((m) => m.exercise_template_id));
  }

  const out: WelcomeRoutine[] = [];
  for (const r of routines) {
    const w = latest.get(r.id);
    const card = w ? await db(getChangeForWorkout(env, userId, w.id)) : null;
    const alreadyApplied = card !== null && card.applied_at !== null;
    let changes: ExerciseChange[] = [];
    if (alreadyApplied) changes = JSON.parse(card!.items_json) as ExerciseChange[];
    else if (w) changes = (await computeChanges(env, userId, r, w)).changes;

    const base = unmanagedOf(r, mapped);
    // What Turn on would do for exercises that only lack a range: same helper as the PUT uses.
    const rangePositions = base.filter((u) => u.why === "noRange").map((u) => u.position);
    let withRange: ExerciseChange[] = [];
    if (w && !alreadyApplied && rangePositions.length > 0) {
      const applied = withDefaultRangeApplied(r, rangePositions);
      if (applied.touched) withRange = (await computeChanges(env, userId, applied.routine, w)).changes;
    }
    out.push({
      id: r.id,
      title: r.title,
      enabledByDefault: true,
      latestWorkout: w ? { id: w.id, startTime: w.start_time } : null,
      alreadyApplied,
      changes,
      unmanaged: base.map((u) => ({ ...u, changeWithDefaultRange: u.why === "noRange" ? (withRange.find((c) => c.position === u.position) ?? null) : null })),
    });
  }
  return { status: "ready", weightUnit: unit, equipment: await loadGym(env, userId), routines: out };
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

  await db(env.DB.batch([...chosen.map((id) => setManagedStmt(env, userId, id, true, all.get(id)!.title)), disableOthersStmt(env, userId, chosen)]));
  if (chosen.length === 0) return [];
  const latest = await latestWorkouts(client);

  const settled = new Set(input.settled ?? []);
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
        const card = await db(getChangeForWorkout(env, userId, workout.id));
        if (card && card.applied_at !== null) {
          const changes = JSON.parse(card.items_json) as ExerciseChange[];
          results.push({ routineId: id, title, status: changes.some(isMaterial) ? "applied" : "unchanged", changes });
          continue;
        }
      }
      if (hevyRoutines >= ROUTINES_PER_TURN_ON) {
        results.push({ routineId: id, title, status: "retry", changes: [] });
        continue;
      }
      hevyRoutines++;
      const r = await withRoutineLease(env, userId, id, () => turnOnRoutine(env, userId, client, id, positions, workout));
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
  const changes = await applyForRoutine(env, userId, routine, workout, "turnOn", client);
  return { status: changes.some(isMaterial) ? "applied" : "unchanged", changes };
}
