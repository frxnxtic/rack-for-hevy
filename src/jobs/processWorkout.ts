import type { Env } from "../env";
import type { HevyRoutine, HevyWorkout } from "../hevy/types";
import { HevyApiError, HevyClient, NetworkError, RateLimitedError } from "../hevy/client";
import { BudgetExhaustedError, reserveEnv } from "../budget";
import { RefreshUnavailableError, RevokedError } from "../auth/tokens";
import { implausibleWeight, learnWeight, reaches, type EquipmentSpec } from "../core/equipment";
import { applyChanges, performedFor, planFromRoutineExercise, type ExerciseChange } from "../core/hevyMap";
import { currentRackNote, routineShows } from "../core/routineMatch";
import { progress, workingMajority, type ProgressState } from "../core/progression";
import { explain } from "../core/explain";
import { DbError, db } from "../db/dbCall";
import { LeaseBusyError, RoutineGoneError, withRoutineLease } from "../db/lease";
import {
  advanceLastWorkoutStart,
  claimEvent,
  finishEvent,
  finishEventStmt,
  getChangeForWorkout,
  getEquipmentRow,
  getManagedRoutine,
  getProgressStates,
  loadComputeInputs,
  insertChangeStmt,
  learnEquipmentSpecStmt,
  markChangeAppliedStmt,
  retryEvent,
  upsertProgressStateStmt,
  type ChangeRow,
  type ProgressStateRow,
} from "../db/repo";

/** `retry`: a transient failure put the event back in the queue; `failed`: it gave up. */
export type ProcessResult = "applied" | "unchanged" | "skipped" | "duplicate" | "retry" | "failed";

/**
 * Handles one webhook event (spec «Обработка тренировки», steps 1–7). The event row must
 * exist; it is claimed atomically, so concurrent or repeated deliveries process it once.
 * A change card is written before the PUT (applied_at NULL) and confirmed after it, so a
 * retry after an ambiguous PUT (timeout, 5xx) resumes from the card instead of recomputing.
 */
export async function processWorkout(env: Env, userId: string, workoutId: string): Promise<ProcessResult> {
  if (!(await claimEvent(env, userId, workoutId))) return "duplicate";
  try {
    const client = new HevyClient(env, userId);
    const pendingCard = await db(getChangeForWorkout(env, userId, workoutId));
    if (pendingCard) {
      return await withRoutineLease(env, userId, pendingCard.routine_id, () =>
        resume(env, userId, workoutId, pendingCard, client),
      );
    }

    const workout = await client.getWorkout(workoutId);
    if (!workout.routine_id) return await skip(env, userId, workoutId);
    const managed = await db(getManagedRoutine(env, userId, workout.routine_id));
    if (!managed || !managed.enabled) return await skip(env, userId, workoutId);
    // A late-logged older workout must not rewrite a routine that newer sessions already moved.
    if (managed.last_workout_start && Date.parse(workout.start_time) < Date.parse(managed.last_workout_start)) {
      return await skip(env, userId, workoutId);
    }

    // Always plan from the current routine: manual edits since the workout win over old snapshots.
    // The lease serialises this GET -> PUT -> state section with undo of the same routine.
    const r = await withRoutineLease(env, userId, workout.routine_id, async () => {
      const routine = await client.getRoutine(workout.routine_id!);
      return applyCore(env, userId, routine, workout, client, [finishEventStmt(env, userId, workoutId, "done")]);
    });
    if (r.stale) return await skip(env, userId, workoutId);
    if (r.changes.length === 0) await db(finishEvent(env, userId, workoutId, "done"));
    return r.changes.some(isMaterial) ? "applied" : "unchanged";
  } catch (e) {
    return settleFailure(env, userId, workoutId, e);
  }
}

/** Ruling J, applied to a failed attempt. Never throws. Writes may use the budget's reserve. */
async function settleFailure(env: Env, userId: string, workoutId: string, e: unknown): Promise<ProcessResult> {
  if (e instanceof RevokedError) return "skipped"; // the user's rows are already gone
  const renv = reserveEnv(env);
  try {
    if (e instanceof RoutineGoneError) {
      // The routine was switched off or removed meanwhile: nothing to do, not a failure.
      await finishEvent(renv, userId, workoutId, "skipped");
      return "skipped";
    } else if (isTransient(e)) {
      await retryEvent(renv, userId, workoutId);
      return "retry";
    } else {
      // Name only: messages of foreign errors could carry response data.
      console.error(`processWorkout failed: ${e instanceof Error ? e.name : typeof e}`);
      await finishEvent(renv, userId, workoutId, "failed");
      return "failed";
    }
  } catch (inner) {
    // The event stays in processing; the cron reclaims it after the stale timeout.
    console.error(`processWorkout could not settle the event: ${inner instanceof Error ? inner.name : typeof inner}`);
    return "retry";
  }
}

async function skip(env: Env, userId: string, workoutId: string): Promise<"skipped"> {
  await db(finishEvent(env, userId, workoutId, "skipped"));
  return "skipped";
}

/**
 * Ruling J (+ D1 failures, network failures, the subrequest budget): transient failures go
 * back to the queue.
 */
export function isTransient(e: unknown): boolean {
  if (
    e instanceof RateLimitedError ||
    e instanceof RefreshUnavailableError ||
    e instanceof DbError ||
    e instanceof LeaseBusyError ||
    e instanceof NetworkError ||
    e instanceof BudgetExhaustedError
  ) {
    return true;
  }
  if (e instanceof HevyApiError) return e.status >= 500;
  const name = (e as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (!(e instanceof Error)) return false;
  // workerd's own per-invocation limit, should Rack's budget ever miscount.
  if (/too many subrequests/i.test(e.message)) return true;
  return e.message === "Timed out waiting for token refresh";
}

/** True when the change alters what the routine shows: weight, range or the Rack note. */
export function isMaterial(c: ExerciseChange): boolean {
  return (
    c.before.weightGrams !== c.after.weightGrams ||
    c.before.range.lower !== c.after.range.lower ||
    c.before.range.upper !== c.after.range.upper ||
    c.before.rackNote !== c.after.rackNote
  );
}

/**
 * What computeChanges needs besides the routine, workout and states, read once per
 * invocation. `specs` memoizes parsed equipment by spec_json, so loads() (memoized per spec
 * object) is computed once per piece of equipment for the whole invocation.
 */
export type ComputeCtx = {
  unit: "kg" | "lbs";
  equipment: Map<string, string>;
  /** exercise_template_id -> equipment id: lets a learned spec be shared between exercises and persisted. */
  equipmentIds: Map<string, string>;
  specs: Map<string, EquipmentSpec | null>;
};

export function computeCtx(unit: "kg" | "lbs", equipment: Map<string, string>, equipmentIds: Map<string, string> = new Map()): ComputeCtx {
  return { unit, equipment, equipmentIds, specs: new Map() };
}

/** Unit and equipment of the user in one D1 batch. */
export async function loadComputeCtx(env: Env, userId: string): Promise<ComputeCtx> {
  const { unit, equipment, equipmentIds } = await db(loadComputeInputs(env, userId));
  return computeCtx(unit, equipment, equipmentIds);
}

function parseSpec(json: string | undefined): EquipmentSpec | null {
  if (!json) return null;
  try {
    const spec = JSON.parse(json) as EquipmentSpec;
    return spec && typeof spec === "object" && spec.kind ? spec : null;
  } catch {
    return null;
  }
}

/**
 * Retry of a workout whose card exists but whose PUT was never confirmed. Never recomputes:
 * the routine shows `after` → the PUT landed; shows `before` → PUT again; anything else →
 * someone edited it in between, so give up (card stays unconfirmed).
 */
export async function resume(env: Env, userId: string, workoutId: string, card: ChangeRow, client: HevyClient): Promise<ProcessResult> {
  const done = finishEventStmt(env, userId, workoutId, "done");
  if (card.applied_at !== null) {
    await db(done.run());
    return "duplicate";
  }
  const changes = JSON.parse(card.items_json) as ExerciseChange[];
  const material = changes.filter(isMaterial);
  const routine = await client.getRoutine(card.routine_id);
  if (!material.every((c) => routineShows(routine, c, "after"))) {
    if (!material.every((c) => routineShows(routine, c, "before"))) {
      await db(finishEvent(env, userId, workoutId, "failed"));
      return "skipped";
    }
    await client.putRoutine(routine.id, applyChanges(routine, material));
  }
  const states = await db(getProgressStates(env, userId, card.routine_id));
  // The gym may have been edited since the card was made: merge into what is stored now.
  const current = new Map<string, EquipmentSpec>();
  for (const id of new Set(changes.flatMap((c) => (c.learned ? [c.learned.equipmentId] : [])))) {
    const row = await db(getEquipmentRow(env, userId, id));
    const spec = row ? parseSpec(row.spec_json) : null;
    if (spec) current.set(id, spec);
  }
  await db(
    env.DB.batch([
      ...stateStmts(env, userId, card.routine_id, changes, states),
      ...learnStmts(env, userId, changes, current),
      markChangeAppliedStmt(env, card.id, Date.now()),
      done,
    ]),
  );
  return "applied";
}

export function stateStmts(
  env: Env,
  userId: string,
  routineId: string,
  changes: ExerciseChange[],
  states: Map<number, ProgressStateRow>,
): D1PreparedStatement[] {
  return changes.map((c) => {
    const s = states.get(c.position);
    const keep = s && s.exercise_template_id === c.templateId;
    return upsertProgressStateStmt(env, userId, routineId, {
      position: c.position,
      exercise_template_id: c.templateId,
      base_lower: keep ? s.base_lower : c.before.range.lower,
      base_upper: keep ? s.base_upper : c.before.range.upper,
      miss_streak: c.stateAfter.missStreak,
      range_extended: c.stateAfter.rangeExtended ? 1 : 0,
    });
  });
}

/**
 * Writes the weights a workout taught the gym. Each is merged into the CURRENT spec of its
 * equipment (`current`), never a snapshot, so a gym edit made since is kept. One UPDATE per
 * equipment; `current` is advanced to the written specs.
 */
export function learnStmts(env: Env, userId: string, changes: ExerciseChange[], current: Map<string, EquipmentSpec>): D1PreparedStatement[] {
  const touched = new Set<string>();
  for (const c of changes) {
    if (!c.learned) continue;
    const spec = current.get(c.learned.equipmentId);
    const grown = spec && learnWeight(spec, c.learned.grams);
    if (!grown) continue;
    current.set(c.learned.equipmentId, grown);
    touched.add(c.learned.equipmentId);
  }
  return [...touched].map((id) => learnEquipmentSpecStmt(env, userId, id, JSON.stringify(current.get(id)!)));
}

/** equipment id -> spec, from what a ComputeCtx already holds. */
function currentSpecs(ctx: ComputeCtx): Map<string, EquipmentSpec> {
  const out = new Map<string, EquipmentSpec>();
  for (const [t, id] of ctx.equipmentIds) {
    const json = ctx.equipment.get(t);
    const spec = json ? parseSpec(json) : null;
    if (spec && !out.has(id)) out.set(id, spec);
  }
  return out;
}

/** Keeps a reused ComputeCtx in step with what was just written. */
function refreshCtx(ctx: ComputeCtx, current: Map<string, EquipmentSpec>, changes: ExerciseChange[]): void {
  for (const c of changes) {
    const id = c.learned?.equipmentId;
    const spec = id && current.get(id);
    if (!id || !spec) continue;
    for (const [t, eid] of ctx.equipmentIds) if (eid === id) ctx.equipment.set(t, JSON.stringify(spec));
  }
}


/** Rule per managed exercise of `routine` against `workout`. No I/O: inputs come from `ctx` and `states`. */
export function computeChanges(ctx: ComputeCtx, routine: HevyRoutine, workout: HevyWorkout, states: Map<number, ProgressStateRow>): ExerciseChange[] {
  const { unit, equipment, equipmentIds, specs } = ctx;
  // Specs learned during this pass, so exercises on the same equipment see them. Never written back to ctx.
  const learnedSpecs = new Map<string, EquipmentSpec>();
  const changes: ExerciseChange[] = [];
  const specOf = (json: string | undefined): EquipmentSpec | null => {
    if (!json) return null;
    if (!specs.has(json)) specs.set(json, parseSpec(json));
    return specs.get(json)!;
  };
  routine.exercises.forEach((ex, position) => {
    const equipmentId = equipmentIds.get(ex.exercise_template_id);
    const learnKey = equipmentId ?? ex.exercise_template_id;
    const stored0 = specOf(equipment.get(ex.exercise_template_id));
    if (!stored0) return; // no equipment mapping: not managed
    let spec = learnedSpecs.get(learnKey) ?? stored0;
    // State of a different exercise at this position (routine was edited) does not carry over.
    const row = states.get(position);
    const stored = row && row.exercise_template_id === ex.exercise_template_id ? row : undefined;
    const plan = planFromRoutineExercise(ex, stored ? { lower: stored.base_lower, upper: stored.base_upper } : null, spec);
    if (!plan) return;
    const performed = performedFor(workout, position, ex.exercise_template_id, routine);
    if (performed.sets.length === 0) return; // not done in this workout: nothing to report

    // A weight logged on working sets exists in the user's gym: learn it before progressing.
    let learned: ExerciseChange["learned"];
    const logged = performed.allWorkingSetsLogged ? workingMajority(performed.sets) : null;
    const grown = logged === null ? null : learnWeight(spec, logged, plan.workingWeight);
    if (logged !== null && grown) {
      spec = grown;
      learnedSpecs.set(learnKey, grown);
      if (equipmentId !== undefined) learned = { equipmentId, grams: logged };
    } else if (logged !== null && logged > 0) {
      // Not learned. Plates define their own loads (kept as logged); anything else unreachable
      // would snap to a wrong rung, so leave such an exercise alone, as for a likely typo.
      const plates = spec.kind.type === "barbell" || spec.kind.type === "plateLoaded";
      if (plates ? implausibleWeight(spec, logged, plan.workingWeight) : !reaches(spec, logged)) return;
    }
    plan.equipment = spec;

    const stateBefore: ProgressState = stored
      ? { missStreak: stored.miss_streak, rangeExtended: stored.range_extended === 1 }
      : { missStreak: 0, rangeExtended: false };
    const result = progress(plan, stateBefore, performed.sets, performed.allWorkingSetsLogged);
    const rackNote = currentRackNote(ex);
    const change: ExerciseChange = {
      position,
      templateId: ex.exercise_template_id,
      title: ex.title,
      reason: result.reason,
      before: { weightGrams: plan.workingWeight, range: { ...plan.sets[0].range }, rackNote },
      after: { weightGrams: result.plan.workingWeight, range: { ...result.plan.sets[0].range }, rackNote },
      targets: result.plan.sets.map((s) => s.target),
      stateBefore,
      stateAfter: result.state,
    };
    // Reason none keeps the existing Rack note as it is.
    if (learned) change.learned = learned;
    if (result.reason.kind !== "none") change.after.rackNote = explain(change, unit) || null;
    changes.push(change);
  });
  return changes;
}

/**
 * Steps 4–7. Order: compute → claim `last_workout_start` (stale → stop) → write the card
 * unconfirmed → one PUT if anything visible changed → one batch: state, card confirmed,
 * `extra` (the event's done). Without a material change the card is written confirmed in
 * that same batch and no PUT happens.
 */
async function applyCore(
  env: Env,
  userId: string,
  routine: HevyRoutine,
  workout: HevyWorkout,
  client: HevyClient,
  extra: D1PreparedStatement[],
  ctx?: ComputeCtx,
): Promise<{ changes: ExerciseChange[]; stale: boolean }> {
  const states = await db(getProgressStates(env, userId, routine.id));
  const cctx = ctx ?? (await loadComputeCtx(env, userId));
  const changes = computeChanges(cctx, routine, workout, states);
  // Serialises workouts of one routine: a newer workout already processed wins.
  if (!(await db(advanceLastWorkoutStart(env, userId, routine.id, workout.start_time)))) {
    return { changes: [], stale: true };
  }
  if (changes.length === 0) return { changes, stale: false };

  const material = changes.filter(isMaterial);
  const card = {
    id: crypto.randomUUID(),
    userId,
    routineId: routine.id,
    workoutId: workout.id,
    createdAt: Date.now(),
    itemsJson: JSON.stringify(changes),
  };
  const current = currentSpecs(cctx);
  const stmts = [...stateStmts(env, userId, routine.id, changes, states), ...learnStmts(env, userId, changes, current)];
  if (material.length === 0) {
    await db(env.DB.batch([...stmts, insertChangeStmt(env, { ...card, appliedAt: Date.now() }), ...extra]));
    refreshCtx(cctx, current, changes);
    return { changes, stale: false };
  }
  // Snapshot before the PUT (spec step 6): a retry resumes from it instead of recomputing.
  await db(insertChangeStmt(env, { ...card, appliedAt: null }).run());
  await client.putRoutine(routine.id, applyChanges(routine, material));
  await db(env.DB.batch([...stmts, markChangeAppliedStmt(env, card.id, Date.now()), ...extra]));
  refreshCtx(cctx, current, changes);
  return { changes, stale: false };
}

/**
 * Shared path of the webhook and Turn on (Task 9): computes and writes the changes of
 * `workout` into `routine`. Turn on must create the managed_routines row first, otherwise
 * the workout counts as stale and nothing is written ([] is returned).
 */
export async function applyForRoutine(
  env: Env,
  userId: string,
  routine: HevyRoutine,
  workout: HevyWorkout,
  source: "webhook" | "turnOn",
  client: HevyClient = new HevyClient(env, userId),
  ctx?: ComputeCtx,
): Promise<ExerciseChange[]> {
  void source; // Same logic for both paths.
  return (await applyCore(env, userId, routine, workout, client, [], ctx)).changes;
}
