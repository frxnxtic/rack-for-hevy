import { afterEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { processWorkout } from "../../src/jobs/processWorkout";
import { undoChange } from "../../src/jobs/undo";
import type { HevyRoutine, PutRoutineBody } from "../../src/hevy/types";
import type { ExerciseChange } from "../../src/core/hevyMap";
import { json, stubFetch } from "../helpers";
import { USER, puts, routine, seedWorld, workout } from "./setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const API = "https://api.hevyapp.com/v1";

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

/** Fake Hevy holding a mutable routine; PUTs are stored. */
function hevy(opts: { putStatus?: number; getStatus?: number } = {}) {
  const state = { routine: routine() };
  const h = stubFetch((c) => {
    if (c.method === "GET" && c.url === `${API}/workouts/w-pull-1`) return json(workout());
    if (c.method === "GET" && c.url === `${API}/routines/r-pull-1`) {
      return opts.getStatus ? json({}, opts.getStatus) : json({ routine: state.routine });
    }
    if (c.method === "PUT" && c.url === `${API}/routines/r-pull-1`) {
      if (opts.putStatus && opts.putStatus !== 200) return json({}, opts.putStatus);
      state.routine = stored(state.routine, JSON.parse(c.body) as PutRoutineBody);
      return json({ routine: state.routine });
    }
    return json({}, 404);
  });
  return { ...h, state };
}

/** Runs the webhook path once and returns the change card id. */
async function applied(): Promise<string> {
  await processWorkout(env, USER, "w-pull-1");
  const row = await env.DB.prepare("SELECT id FROM changes WHERE hevy_user_id = ?").bind(USER).first<{ id: string }>();
  return row!.id;
}

const weights = (h: { state: { routine: HevyRoutine } }, pos = 0) => h.state.routine.exercises[pos].sets.map((s) => s.weight_kg);
const stateRow = () => env.DB.prepare("SELECT miss_streak, range_extended FROM progress_state WHERE position = 0").first();
const undoneAt = (id: string) =>
  env.DB.prepare("SELECT undone_at FROM changes WHERE id = ?").bind(id).first<{ undone_at: number | null }>().then((r) => r!.undone_at);

describe("undoChange", () => {
  it("restores weight, range and note with one PUT, and the progress state", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    expect(weights(h)).toEqual([59, 59, 59]);
    const putsBefore = puts(h.calls).length;

    const res = await undoChange(env, USER, id);
    expect(res).toEqual({ restored: 1, skipped: [] });
    expect(puts(h.calls)).toHaveLength(putsBefore + 1);
    expect(weights(h)).toEqual([52, 52, 52]);
    expect(h.state.routine.exercises[0].pinned_notes).toEqual([]);
    expect(h.state.routine.exercises[0].sets.map((s) => s.rep_range)).toEqual([
      { start: 8, end: 12 },
      { start: 8, end: 12 },
      { start: 8, end: 12 },
    ]);
    expect(await undoneAt(id)).toEqual(expect.any(Number));
    const items = JSON.parse(
      (await env.DB.prepare("SELECT items_json FROM changes WHERE id = ?").bind(id).first<{ items_json: string }>())!.items_json,
    ) as ExerciseChange[];
    expect(await stateRow()).toEqual({
      miss_streak: items[0].stateBefore.missStreak,
      range_extended: items[0].stateBefore.rangeExtended ? 1 : 0,
    });
  });

  it("a manual weight edit after the change: that position is manual, no PUT, not marked undone", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    for (const s of h.state.routine.exercises[0].sets) s.weight_kg = 62;
    const putsBefore = puts(h.calls).length;

    expect(await undoChange(env, USER, id)).toEqual({ restored: 0, skipped: [{ position: 0, reason: "manual" }] });
    expect(puts(h.calls)).toHaveLength(putsBefore);
    expect(weights(h)).toEqual([62, 62, 62]);
    expect(await undoneAt(id)).toBeNull();
  });

  it("manual position is skipped while the others are restored", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    // Add a second exercise item to the card by hand: Seated Row (position 1) as if it had been changed.
    const row = (await env.DB.prepare("SELECT items_json FROM changes WHERE id = ?").bind(id).first<{ items_json: string }>())!;
    const items = JSON.parse(row.items_json) as ExerciseChange[];
    const second: ExerciseChange = {
      ...items[0],
      position: 1,
      templateId: "TPL-ROW",
      title: "Seated Row",
      before: { weightGrams: 60000, range: items[0].before.range, rackNote: null },
      after: { weightGrams: 61000, range: items[0].before.range, rackNote: null },
    };
    await env.DB.prepare("UPDATE changes SET items_json = ? WHERE id = ?").bind(JSON.stringify([items[0], second]), id).run();
    // Row currently shows 60 kg (not 61): manual. Its ranges in the fixture may differ, so it is manual either way.
    const res = await undoChange(env, USER, id);
    expect(res.restored).toBe(1);
    expect(res.skipped).toEqual([{ position: 1, reason: "manual" }]);
    expect(weights(h)).toEqual([52, 52, 52]);
  });

  it("a later applied card for the same position makes the older one superseded", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    const row = (await env.DB.prepare("SELECT items_json, created_at FROM changes WHERE id = ?").bind(id).first<{ items_json: string; created_at: number }>())!;
    await env.DB.prepare(
      "INSERT INTO changes (id, hevy_user_id, routine_id, workout_id, created_at, items_json, undone_at, applied_at) VALUES ('later', ?, 'r-pull-1', 'w2', ?, ?, NULL, ?)",
    )
      .bind(USER, row.created_at + 1000, row.items_json, row.created_at + 1000)
      .run();
    const putsBefore = puts(h.calls).length;

    expect(await undoChange(env, USER, id)).toEqual({ restored: 0, skipped: [{ position: 0, reason: "superseded" }] });
    expect(puts(h.calls)).toHaveLength(putsBefore);
    expect(await undoneAt(id)).toBeNull();
  });

  it("a later card that was itself undone does not supersede", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    const row = (await env.DB.prepare("SELECT items_json, created_at FROM changes WHERE id = ?").bind(id).first<{ items_json: string; created_at: number }>())!;
    await env.DB.prepare(
      "INSERT INTO changes (id, hevy_user_id, routine_id, workout_id, created_at, items_json, undone_at, applied_at) VALUES ('later', ?, 'r-pull-1', 'w2', ?, ?, ?, ?)",
    )
      .bind(USER, row.created_at + 1000, row.items_json, row.created_at + 2000, row.created_at + 1000)
      .run();
    expect((await undoChange(env, USER, id)).restored).toBe(1);
  });

  it("a second undo of the same card is a 409", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    await undoChange(env, USER, id);
    await expect(undoChange(env, USER, id)).rejects.toMatchObject({ status: 409 });
  });

  it("an unconfirmed card (applied_at NULL) is a 409; an unknown or foreign card is a 404", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    await env.DB.prepare("UPDATE changes SET applied_at = NULL WHERE id = ?").bind(id).run();
    await expect(undoChange(env, USER, id)).rejects.toMatchObject({ status: 409 });
    await expect(undoChange(env, USER, "nope")).rejects.toMatchObject({ status: 404 });
    await expect(undoChange(env, "someone-else", id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("POST /api/changes/:id/undo", () => {
  const post = (id: string, cookie?: string) =>
    SELF.fetch(`https://example.com/api/changes/${id}/undo`, { method: "POST", headers: cookie ? { cookie } : {} });

  async function session(userId = USER) {
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, hevy_user_id, expires_at) VALUES ('sess1', ?, ?)")
      .bind(userId, Date.now() + 3_600_000)
      .run();
    return "rack_session=sess1";
  }

  it("401 without a session", async () => {
    expect((await post("x")).status).toBe(401);
  });

  it("401 for an expired session", async () => {
    await seedWorld();
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, hevy_user_id, expires_at) VALUES ('sess1', ?, ?)")
      .bind(USER, Date.now() - 1000)
      .run();
    expect((await post("x", "rack_session=sess1")).status).toBe(401);
  });

  it("returns restored/skipped JSON; the card of another user is a 404", async () => {
    await seedWorld();
    const h = hevy();
    restore = h.restore;
    const id = await applied();
    const other = await session("other-user");
    expect((await post(id, other)).status).toBe(404);
    const ok = await post(id, await session());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ restored: 1, skipped: [] });
    expect((await post(id, "rack_session=sess1")).status).toBe(409);
  });

  it("a transient Hevy failure is a 503 try_again", async () => {
    await seedWorld();
    const h = hevy();
    const id = await applied();
    h.restore();
    const down = hevy({ putStatus: 503 });
    restore = down.restore;
    down.state.routine = h.state.routine;
    const res = await post(id, await session());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "try_again" });
    expect(await undoneAt(id)).toBeNull();
  });
});
