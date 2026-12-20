import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { processWorkout } from "../../src/jobs/processWorkout";
import type { PutRoutineBody } from "../../src/hevy/types";
import type { ExerciseChange } from "../../src/core/hevyMap";
import { json } from "../helpers";
import { USER, fakeHevy, puts, routine, seedWorld, workout } from "./setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const eventRow = () =>
  env.DB.prepare("SELECT status, attempts FROM events WHERE hevy_user_id = ? AND workout_id = 'w-pull-1'")
    .bind(USER)
    .first<{ status: string; attempts: number }>();

describe("processWorkout", () => {
  it("closes the range on a managed routine: one PUT, next stack weight, Rack note, changes row", async () => {
    await seedWorld();
    const h = fakeHevy(workout(), routine());
    restore = h.restore;

    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");

    const p = puts(h.calls);
    expect(p).toHaveLength(1);
    const body = JSON.parse(p[0].body) as PutRoutineBody;
    const lat = body.routine.exercises[0];
    expect(lat.sets.map((s) => s.weight_kg)).toEqual([59, 59, 59]);
    expect(lat.pinned_notes).toEqual([{ content: "Rack · 59 kg next: 3×12 closed at 52 kg." }]);
    // Unmanaged exercises (no equipment mapping) are sent back untouched.
    expect(body.routine.exercises[1].sets.map((s) => s.weight_kg)).toEqual([20, 60, 60, 60]);
    expect(body.routine.exercises[1].pinned_notes).toEqual([
      { content: "Pause at the chest" },
      { content: "Rack · Targets 10/10/10 at 60 kg." },
    ]);

    const row = await env.DB.prepare("SELECT routine_id, workout_id, items_json, undone_at FROM changes WHERE hevy_user_id = ?")
      .bind(USER)
      .first<{ routine_id: string; workout_id: string; items_json: string; undone_at: number | null }>();
    expect(row?.routine_id).toBe("r-pull-1");
    expect(row?.workout_id).toBe("w-pull-1");
    expect(row?.undone_at).toBeNull();
    const items = JSON.parse(row!.items_json) as ExerciseChange[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      position: 0,
      templateId: "TPL-LAT",
      reason: { kind: "increaseWeight", from: 52000, to: 59000 },
      before: { weightGrams: 52000, range: { lower: 8, upper: 12 }, rackNote: null },
      after: { weightGrams: 59000, range: { lower: 8, upper: 12 }, rackNote: "Rack · 59 kg next: 3×12 closed at 52 kg." },
    });

    const state = await env.DB.prepare("SELECT * FROM progress_state WHERE hevy_user_id = ? AND position = 0")
      .bind(USER)
      .first<{ base_lower: number; base_upper: number; miss_streak: number; range_extended: number; exercise_template_id: string }>();
    expect(state).toMatchObject({ base_lower: 8, base_upper: 12, miss_streak: 0, range_extended: 0, exercise_template_id: "TPL-LAT" });

    const managed = await env.DB.prepare("SELECT last_workout_start FROM managed_routines WHERE hevy_user_id = ?")
      .bind(USER)
      .first<{ last_workout_start: string }>();
    expect(managed?.last_workout_start).toBe("2026-12-18T17:00:00Z");
    expect((await eventRow())?.status).toBe("done");
  });

  it("a repeated delivery of the same workout is a duplicate and never PUTs again", async () => {
    await seedWorld();
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");
    for (let i = 0; i < 3; i++) expect(await processWorkout(env, USER, "w-pull-1")).toBe("duplicate");
    expect(puts(h.calls)).toHaveLength(1);
  });

  it("skips a disabled routine without a PUT", async () => {
    await seedWorld({ enabled: false });
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("skipped");
    expect(puts(h.calls)).toHaveLength(0);
    expect((await eventRow())?.status).toBe("skipped");
  });

  it("skips a workout without routine_id without a PUT", async () => {
    await seedWorld();
    const w = { ...workout(), routine_id: null };
    const h = fakeHevy(w, routine());
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("skipped");
    expect(puts(h.calls)).toHaveLength(0);
  });

  it("skips a workout older than the last processed one for the routine", async () => {
    await seedWorld({ lastStart: "2026-12-19T17:00:00Z" });
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("skipped");
    expect(puts(h.calls)).toHaveLength(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM changes").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("plans from the current routine: manual 55 kg, done at 52 kg on top reps -> adopt 55 -> 52", async () => {
    await seedWorld({ stackKg: [45, 52, 55, 59] });
    const r = routine();
    for (const s of r.exercises[0].sets) s.weight_kg = 55;
    const h = fakeHevy(workout(), r);
    restore = h.restore;

    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");
    const body = JSON.parse(puts(h.calls)[0].body) as PutRoutineBody;
    expect(body.routine.exercises[0].sets.map((s) => s.weight_kg)).toEqual([52, 52, 52]);
    const row = await env.DB.prepare("SELECT items_json FROM changes").first<{ items_json: string }>();
    const items = JSON.parse(row!.items_json) as ExerciseChange[];
    expect(items[0].reason).toEqual({ kind: "adoptActualWeight", from: 55000, to: 52000 });
  });

  it("records a silent miss (no PUT) and keeps it in the feed", async () => {
    await seedWorld();
    const w = workout();
    w.exercises[0].sets[2].reps = 6;
    const h = fakeHevy(w, routine());
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("unchanged");
    expect(puts(h.calls)).toHaveLength(0);
    const row = await env.DB.prepare("SELECT items_json FROM changes").first<{ items_json: string }>();
    const items = JSON.parse(row!.items_json) as ExerciseChange[];
    expect(items[0].reason).toEqual({ kind: "none" });
    expect(items[0].stateAfter).toEqual({ missStreak: 1, rangeExtended: false });
    const state = await env.DB.prepare("SELECT miss_streak FROM progress_state WHERE position = 0").first<{ miss_streak: number }>();
    expect(state?.miss_streak).toBe(1);
  });

  it("429 leaves the event pending with attempts = 1", async () => {
    await seedWorld();
    const h = fakeHevy(workout(), routine(), () => json({}, 429));
    restore = h.restore;
    await processWorkout(env, USER, "w-pull-1");
    expect(await eventRow()).toEqual({ status: "pending", attempts: 1 });
    expect(puts(h.calls)).toHaveLength(0);
  });

  it("a non-transient API error fails the event without retry", async () => {
    await seedWorld();
    const h = fakeHevy(workout(), routine(), (url) => (url.includes("/routines/") ? json({}, 404) : null));
    restore = h.restore;
    await processWorkout(env, USER, "w-pull-1");
    expect(await eventRow()).toEqual({ status: "failed", attempts: 0 });
  });
});
