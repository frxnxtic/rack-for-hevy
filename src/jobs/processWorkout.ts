import type { Env } from "../env";
import type { HevyRoutine, HevyRoutineExercise, HevyWorkout } from "../hevy/types";
import { HevyApiError, HevyClient, RateLimitedError } from "../hevy/client";
import { RefreshUnavailableError, RevokedError } from "../auth/tokens";
import type { EquipmentSpec } from "../core/equipment";
import { applyChanges, performedFor, planFromRoutineExercise, RACK_PREFIX, type ExerciseChange } from "../core/hevyMap";
import { progress, type ProgressState } from "../core/progression";
import { explain } from "../core/explain";
import {
  claimEvent,
  finishEvent,
  getEquipmentByTemplate,
  getManagedRoutine,
  getProgressStates,
  getUser,
  insertChangeStmt,
  retryEvent,
  setLastWorkoutStartStmt,
  upsertProgressStateStmt,
} from "../db/repo";

export type ProcessResult = "applied" | "unchanged" | "skipped" | "duplicate";

/**
 * Handles one webhook event (spec «Обработка тренировки», steps 1–7). The event row must
 * exist; it is claimed atomically, so concurrent or repeated deliveries process it once.
 */
export async function processWorkout(env: Env, userId: string, workoutId: string): Promise<ProcessResult> {
  if (!(await claimEvent(env, userId, workoutId))) return "duplicate";
  try {
    const client = new HevyClient(env, userId);
    const workout = await client.getWorkout(workoutId);

    if (!workout.routine_id) return await skip(env, userId, workoutId);
    const managed = await getManagedRoutine(env, userId, workout.routine_id);
    if (!managed || !managed.enabled) return await skip(env, userId, workoutId);
    // A late-logged older workout must not rewrite a routine that newer sessions already moved.
    if (managed.last_workout_start && Date.parse(workout.start_time) < Date.parse(managed.last_workout_start)) {
      return await skip(env, userId, workoutId);
    }

    // Always plan from the current routine: manual edits since the workout win over old snapshots.
    const routine = await client.getRoutine(workout.routine_id);
    const changes = await applyForRoutine(env, userId, routine, workout, "webhook", client);
    await finishEvent(env, userId, workoutId, "done");
    return changes.some(isMaterial) ? "applied" : "unchanged";
  } catch (e) {
    if (e instanceof RevokedError) return "skipped"; // the user's rows are already gone
    if (isTransient(e)) {
      await retryEvent(env, userId, workoutId);
    } else {
      // Name only: messages of foreign errors could carry response data.
      console.error(`processWorkout failed: ${e instanceof Error ? e.name : typeof e}`);
      await finishEvent(env, userId, workoutId, "failed");
    }
    return "skipped";
  }
}

async function skip(env: Env, userId: string, workoutId: string): Promise<"skipped"> {
  await finishEvent(env, userId, workoutId, "skipped");
  return "skipped";
}

/** Ruling J: transient failures go back to the queue. */
function isTransient(e: unknown): boolean {
  if (e instanceof RateLimitedError || e instanceof RefreshUnavailableError) return true;
  if (e instanceof HevyApiError) return e.status >= 500;
  const name = (e as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return true;
  return e instanceof Error && e.message === "Timed out waiting for token refresh";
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

function currentRackNote(ex: HevyRoutineExercise): string | null {
  const notes = ex.pinned_notes ? ex.pinned_notes.map((n) => n.content) : ex.notes ? [ex.notes] : [];
  return notes.find((n) => n.startsWith(RACK_PREFIX)) ?? null;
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
 * Steps 4–7: computes the rule for every managed exercise of `routine` against `workout`,
 * PUTs the routine once if anything visible changed, then stores progression state, the
 * feed card and `last_workout_start`. Also used by Turn on (Task 9), which must create the
 * managed_routines row first. Exercises without an equipment mapping are not managed.
 */
export async function applyForRoutine(
  env: Env,
  userId: string,
  routine: HevyRoutine,
  workout: HevyWorkout,
  source: "webhook" | "turnOn",
  client: HevyClient = new HevyClient(env, userId),
): Promise<ExerciseChange[]> {
  void source; // Same logic for both paths; kept for callers and future logging.
  const user = await getUser(env, userId);
  const unit = user?.weight_unit === "lbs" ? "lbs" : "kg";
  const equipment = await getEquipmentByTemplate(env, userId);
  const states = await getProgressStates(env, userId, routine.id);

  const changes: ExerciseChange[] = [];
  routine.exercises.forEach((ex, position) => {
    const spec = parseSpec(equipment.get(ex.exercise_template_id));
    if (!spec) return;
    // State of a different exercise at this position (routine was edited) does not carry over.
    const row = states.get(position);
    const stored = row && row.exercise_template_id === ex.exercise_template_id ? row : undefined;
    const plan = planFromRoutineExercise(ex, stored ? { lower: stored.base_lower, upper: stored.base_upper } : null, spec);
    if (!plan) return;
    const performed = performedFor(workout, position, ex.exercise_template_id, routine);
    if (performed.sets.length === 0) return; // not done in this workout: nothing to report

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
    if (result.reason.kind !== "none") change.after.rackNote = explain(change, unit) || null;
    changes.push(change);
  });

  const material = changes.filter(isMaterial);
  if (material.length > 0) await client.putRoutine(routine.id, applyChanges(routine, material));

  // State is written only after a successful PUT, so a transient PUT failure retries cleanly.
  const stmts: D1PreparedStatement[] = changes.map((c) => {
    const s = states.get(c.position);
    const keep = s && s.exercise_template_id === c.templateId;
    return upsertProgressStateStmt(env, userId, routine.id, {
      position: c.position,
      exercise_template_id: c.templateId,
      base_lower: keep ? s.base_lower : c.before.range.lower,
      base_upper: keep ? s.base_upper : c.before.range.upper,
      miss_streak: c.stateAfter.missStreak,
      range_extended: c.stateAfter.rangeExtended ? 1 : 0,
    });
  });
  if (changes.length > 0) {
    stmts.push(
      insertChangeStmt(env, {
        id: crypto.randomUUID(),
        userId,
        routineId: routine.id,
        workoutId: workout.id,
        createdAt: Date.now(),
        itemsJson: JSON.stringify(changes),
      }),
    );
  }
  const managed = await getManagedRoutine(env, userId, routine.id);
  const last = managed?.last_workout_start;
  if (!last || Date.parse(workout.start_time) >= Date.parse(last)) {
    stmts.push(setLastWorkoutStartStmt(env, userId, routine.id, workout.start_time));
  }
  if (stmts.length > 0) await env.DB.batch(stmts);
  return changes;
}
