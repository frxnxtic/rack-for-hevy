import type { Env } from "../env";
import { RevokedError } from "../auth/tokens";
import { ApiError } from "../api/errors";
import { guessGym, type GuessedEquipment } from "../core/gymGuess";
import type { EquipmentSpec } from "../core/equipment";
import { withDefaultRange, type ExerciseChange } from "../core/hevyMap";
import { DbError, db } from "../db/dbCall";
import { LeaseBusyError, RoutineGoneError, withRoutineLease } from "../db/lease";
import {
  countEquipment,
  disableOthersStmt,
  getChangeForWorkout,
  getUser,
  insertEquipmentStmt,
  listEquipment,
  setManagedStmt,
  upsertMappingStmt,
} from "../db/repo";
import { HevyApiError, HevyClient } from "../hevy/client";
import type { HevyExerciseTemplate, HevyRoutine, HevyWorkout } from "../hevy/types";
import { applyForRoutine, computeChanges, isMaterial, isTransient, resume } from "./processWorkout";

const WORKOUT_PAGES = 3;
const HISTORY_DAYS = 90;
const FETCH_CHUNK = 5;

export type GymItem = GuessedEquipment & { exercises: { templateId: string; title: string }[] };
export type UnmanagedExercise = { position: number; title: string; why: "noRange" | "noWeight" };
export type WelcomeRoutine = {
  id: string;
  title: string;
  enabledByDefault: true;
  latestWorkout: { id: string; startTime: string } | null;
  changes: ExerciseChange[];
  unmanaged: UnmanagedExercise[];
};
export type Welcome = { weightUnit: "kg" | "lbs"; equipment: GymItem[]; routines: WelcomeRoutine[] };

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

/** Reads templates and 90 days of history for every exercise, guesses the gym and saves it (first writer wins). */
async function guessAndSaveGym(env: Env, userId: string, client: HevyClient, routines: HevyRoutine[], unit: "kg" | "lbs"): Promise<void> {
  const titles = templateTitles(routines);
  const since = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();
  const inputs = (
    await inChunks([...titles.keys()], async (templateId) => {
      try {
        const [template, history] = await Promise.all([client.getExerciseTemplate(templateId), client.getExerciseHistory(templateId, since)]);
        return { templateId, template: template as HevyExerciseTemplate, history };
      } catch (e) {
        if (e instanceof HevyApiError && e.status === 404) return null; // a deleted template: not managed
        throw e;
      }
    })
  ).filter((x) => x !== null);
  const guessed = guessGym(inputs, unit);
  const stmts: D1PreparedStatement[] = [];
  for (const g of guessed) {
    // Ids are global in D1: namespace the guessed ids by user.
    const id = `${userId}:${g.id}`;
    stmts.push(insertEquipmentStmt(env, userId, id, g.name, JSON.stringify(g.spec), true));
    for (const t of g.templateIds) stmts.push(upsertMappingStmt(env, userId, t, id, titles.get(t) ?? null, true));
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
function whyUnmanaged(ex: HevyRoutine["exercises"][number]): "noRange" | "noWeight" | null {
  const working = ex.sets.filter((s) => isWorking(s.type));
  if (!working.some((s) => s.weight_kg !== null)) return "noWeight";
  if (working.some((s) => s.rep_range?.start == null || s.rep_range?.end == null)) return "noRange";
  return null;
}

/**
 * «Here's what I'd do». Saves the guessed gym when the user has none yet; everything else is
 * read-only: nothing is written to Hevy, and no change or progress rows are created.
 */
export async function buildWelcome(env: Env, userId: string): Promise<Welcome> {
  const client = new HevyClient(env, userId);
  const user = await db(getUser(env, userId));
  const unit = user?.weight_unit === "lbs" ? "lbs" : "kg";
  const routines = await client.getRoutines();
  if ((await db(countEquipment(env, userId))) === 0) await guessAndSaveGym(env, userId, client, routines, unit);
  const latest = await latestWorkouts(client);

  const out: WelcomeRoutine[] = [];
  for (const r of routines) {
    const w = latest.get(r.id);
    const unmanaged: UnmanagedExercise[] = [];
    r.exercises.forEach((ex, position) => {
      const why = whyUnmanaged(ex);
      if (why) unmanaged.push({ position, title: ex.title, why });
    });
    out.push({
      id: r.id,
      title: r.title,
      enabledByDefault: true,
      latestWorkout: w ? { id: w.id, startTime: w.start_time } : null,
      changes: w ? (await computeChanges(env, userId, r, w)).changes : [],
      unmanaged,
    });
  }
  return { weightUnit: unit, equipment: await loadGym(env, userId), routines: out };
}

export type TurnOnInput = { routineIds: string[]; defaultRangeFor: { routineId: string; position: number }[] };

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

  const results: TurnOnResult[] = [];
  for (const id of chosen) {
    const title = all.get(id)!.title;
    const positions = input.defaultRangeFor.filter((d) => d.routineId === id).map((d) => d.position);
    try {
      const r = await withRoutineLease(env, userId, id, () => turnOnRoutine(env, userId, client, id, positions, latest.get(id)));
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
