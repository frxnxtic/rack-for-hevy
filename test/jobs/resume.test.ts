import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { applyForRoutine, processWorkout } from "../../src/jobs/processWorkout";
import type { Env } from "../../src/env";
import type { HevyRoutine, PutRoutineBody } from "../../src/hevy/types";
import { json, stubFetch } from "../helpers";
import { USER, puts, routine, seedWorld, workout } from "./setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const API = "https://api.hevyapp.com/v1";

/** What Hevy would store after a PUT. */
function stored(prev: HevyRoutine, body: PutRoutineBody): HevyRoutine {
  return {
    ...prev,
    exercises: body.routine.exercises.map((ex, i) => ({
      ...prev.exercises[i],
      notes: null,
      pinned_notes: ex.pinned_notes.map((n, k) => ({ id: `n${i}-${k}`, content: n.content, created_at: "" })),
      sets: ex.sets.map((s, k) => ({ index: k, ...s })),
    })),
  };
}

/** Fake Hevy with a mutable routine; `putStatus` decides the PUT answer, `land` whether it is stored. */
function statefulHevy(opts: { putStatus: () => number; land: () => boolean }) {
  const state = { routine: routine() };
  const h = stubFetch((c) => {
    if (c.method === "GET" && c.url === `${API}/workouts/w-pull-1`) return json(workout());
    if (c.method === "GET" && c.url === `${API}/routines/r-pull-1`) return json({ routine: state.routine });
    if (c.method === "PUT" && c.url === `${API}/routines/r-pull-1`) {
      if (opts.land()) state.routine = stored(state.routine, JSON.parse(c.body) as PutRoutineBody);
      const st = opts.putStatus();
      return st === 200 ? json({ routine: state.routine }) : json({}, st);
    }
    return json({}, 404);
  });
  return { ...h, state };
}

const eventRow = () =>
  env.DB.prepare("SELECT status, attempts FROM events WHERE workout_id = 'w-pull-1'").first<{ status: string; attempts: number }>();
const card = () => env.DB.prepare("SELECT applied_at, items_json FROM changes").all<{ applied_at: number | null; items_json: string }>();
const latState = () => env.DB.prepare("SELECT miss_streak, base_upper FROM progress_state WHERE position = 0").first();

/** env whose D1 fails on `batch` or on statements matching `sqlPart`. */
function failingDb(opts: { batch?: boolean; sqlPart?: string }): Env {
  const real = env.DB;
  const DB = new Proxy(real, {
    get(t, p) {
      if (p === "batch" && opts.batch) return () => Promise.reject(new Error("D1_ERROR: boom"));
      if (p === "prepare" && opts.sqlPart) {
        return (sql: string) => {
          if (sql.includes(opts.sqlPart!)) throw new Error("D1_ERROR: boom");
          return real.prepare(sql);
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { ...env, DB } as Env;
}

describe("retry after an ambiguous PUT", () => {
  it("PUT answered 504 but landed: the retry confirms without a second PUT", async () => {
    await seedWorld();
    let status = 504;
    const h = statefulHevy({ putStatus: () => status, land: () => true });
    restore = h.restore;

    await processWorkout(env, USER, "w-pull-1");
    expect(await eventRow()).toEqual({ status: "pending", attempts: 1 });
    expect((await card()).results[0].applied_at).toBeNull();
    expect(await latState()).toBeNull();

    status = 200;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");
    expect(puts(h.calls)).toHaveLength(1);
    const rows = (await card()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0].applied_at).toEqual(expect.any(Number));
    expect(JSON.parse(rows[0].items_json)[0].reason.kind).toBe("increaseWeight");
    expect(await latState()).toEqual({ miss_streak: 0, base_upper: 12 });
    expect(h.state.routine.exercises[0].sets.map((s) => s.weight_kg)).toEqual([59, 59, 59]);
    expect((await eventRow())?.status).toBe("done");
  });

  it("PUT answered 504 and did not land: the retry PUTs exactly once more", async () => {
    await seedWorld();
    let status = 504;
    const h = statefulHevy({ putStatus: () => status, land: () => status === 200 });
    restore = h.restore;

    await processWorkout(env, USER, "w-pull-1");
    status = 200;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");
    expect(puts(h.calls)).toHaveLength(2);
    expect(h.state.routine.exercises[0].sets.map((s) => s.weight_kg)).toEqual([59, 59, 59]);
    expect((await card()).results[0].applied_at).toEqual(expect.any(Number));
    expect(await latState()).toEqual({ miss_streak: 0, base_upper: 12 });
  });

  it("routine edited by hand between attempts: the event fails and the card stays unconfirmed", async () => {
    await seedWorld();
    const h = statefulHevy({ putStatus: () => 504, land: () => false });
    restore = h.restore;
    await processWorkout(env, USER, "w-pull-1");
    for (const s of h.state.routine.exercises[0].sets) s.weight_kg = 55;
    await processWorkout(env, USER, "w-pull-1");
    expect(puts(h.calls)).toHaveLength(1);
    expect((await eventRow())?.status).toBe("failed");
    expect((await card()).results[0].applied_at).toBeNull();
  });

  it("D1 batch fails after the PUT: transient, and the retry confirms without a second PUT", async () => {
    await seedWorld();
    const h = statefulHevy({ putStatus: () => 200, land: () => true });
    restore = h.restore;
    await processWorkout(failingDb({ batch: true }), USER, "w-pull-1");
    expect(await eventRow()).toEqual({ status: "pending", attempts: 1 });
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");
    expect(puts(h.calls)).toHaveLength(1);
    expect((await card()).results[0].applied_at).toEqual(expect.any(Number));
  });

  it("D1 error before the PUT is transient", async () => {
    await seedWorld();
    const h = statefulHevy({ putStatus: () => 200, land: () => true });
    restore = h.restore;
    await processWorkout(failingDb({ sqlPart: "FROM exercise_equipment" }), USER, "w-pull-1");
    expect(await eventRow()).toEqual({ status: "pending", attempts: 1 });
    expect(puts(h.calls)).toHaveLength(0);
  });
});

describe("applyForRoutine", () => {
  it("a newer workout already holds the routine: stale, no PUT, no card", async () => {
    await seedWorld({ lastStart: "2026-12-19T17:00:00Z" });
    const h = statefulHevy({ putStatus: () => 200, land: () => true });
    restore = h.restore;
    expect(await applyForRoutine(env, USER, routine(), workout(), "webhook")).toEqual([]);
    expect(puts(h.calls)).toHaveLength(0);
    expect((await card()).results).toHaveLength(0);
  });
});
