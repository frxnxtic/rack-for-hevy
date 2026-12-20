import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { USER, clone, fakeHevyWorld, getsOf, pullRoutine, pullWorkout, puts, req, seedApi } from "./setup";
import type { HevyRoutine, HevyWorkout } from "../../src/hevy/types";

let restore: (() => void) | undefined;
beforeEach(() => seedApi());
afterEach(() => {
  restore?.();
  restore = undefined;
});

const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE hevy_user_id = ?`).bind(USER).first<{ n: number }>())!.n;

function legRoutine(): HevyRoutine {
  const r = clone(pullRoutine());
  r.id = "r-leg-1";
  r.title = "Leg Day";
  return r;
}
function legWorkout(): HevyWorkout {
  const w = clone(pullWorkout());
  w.id = "w-leg-1";
  w.routine_id = "r-leg-1";
  return w;
}

describe("GET /api/me", () => {
  it("returns username and unit", async () => {
    expect(await (await req("/api/me")).json()).toEqual({ username: "tester", weightUnit: "kg" });
  });
});

describe("401 / 404 guards", () => {
  it("every /api route answers 401 without a valid session", async () => {
    const routes: [string, string][] = [
      ["GET", "/api/me"], ["GET", "/api/welcome"], ["POST", "/api/welcome/turn-on"], ["GET", "/api/routines"],
      ["PUT", "/api/routines"], ["GET", "/api/equipment"], ["POST", "/api/equipment"], ["PUT", "/api/equipment/x"],
      ["DELETE", "/api/equipment/x"], ["PUT", "/api/exercise-equipment/t"], ["GET", "/api/changes"],
      ["POST", "/api/changes/x/undo"], ["POST", "/api/disconnect"],
    ];
    for (const [method, path] of routes) {
      expect((await req(path, { method, cookie: null })).status, `${method} ${path}`).toBe(401);
      expect((await req(path, { method, cookie: "rack_session=nope" })).status, `${method} ${path} bad`).toBe(401);
    }
  });
});

describe("GET /api/welcome", () => {
  it("guesses and saves the gym, previews changes, writes nothing to Hevy", async () => {
    const h = fakeHevyWorld();
    restore = h.restore;
    const res = await req("/api/welcome");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    expect(puts(h.calls)).toHaveLength(0);
    expect(await count("changes")).toBe(0);
    expect(await count("progress_state")).toBe(0);
    expect(await count("managed_routines")).toBe(0);
    expect(await count("equipment")).toBeGreaterThan(0);
    expect(await count("exercise_equipment")).toBe(4);

    expect(body.status).toBe("ready");
    expect(body.weightUnit).toBe("kg");
    const names = body.equipment.map((e: any) => e.templateIds).flat().sort();
    expect(names).toEqual(["TPL-FACE", "TPL-HAM", "TPL-LAT", "TPL-ROW"]);
    expect(body.equipment.every((e: any) => e.id && e.name && e.spec.kind && Array.isArray(e.exercises))).toBe(true);

    expect(body.routines).toHaveLength(1);
    const r = body.routines[0];
    expect(r).toMatchObject({ id: "r-pull-1", title: "Pull Day", enabledByDefault: true });
    const lat = r.changes.find((c: any) => c.templateId === "TPL-LAT");
    expect(lat.reason).toMatchObject({ kind: "increaseWeight", from: 52000, to: 59000 });
    expect(lat.after.rackNote).toContain("Rack · ");
    expect(r.unmanaged).toEqual([]);
  });

  it("a second call reuses the saved gym and reads no templates or history", async () => {
    const h = fakeHevyWorld();
    restore = h.restore;
    const a = (await (await req("/api/welcome")).json()) as any;
    const before = h.calls.length;
    const b = (await (await req("/api/welcome")).json()) as any;
    expect(getsOf(h.calls.slice(before), "exercise_templates")).toHaveLength(0);
    expect(getsOf(h.calls.slice(before), "exercise_history")).toHaveLength(0);
    expect(b.equipment).toEqual(a.equipment);
  });

  it("does not overwrite a gym the user already edited", async () => {
    const h = fakeHevyWorld();
    restore = h.restore;
    await req("/api/welcome");
    await env.DB.prepare("UPDATE equipment SET name = 'My cables' WHERE hevy_user_id = ?").bind(USER).run();
    const b = (await (await req("/api/welcome")).json()) as any;
    expect(b.equipment.some((e: any) => e.name === "My cables")).toBe(true);
  });

  it("lists exercises without a rep range or weight as unmanaged", async () => {
    const r = pullRoutine();
    r.exercises[2].sets.forEach((s) => (s.rep_range = null)); // Face Pull
    r.exercises[3].sets.forEach((s) => (s.weight_kg = null)); // Hammer Curl
    const h = fakeHevyWorld({ routines: [r] });
    restore = h.restore;
    const body = (await (await req("/api/welcome")).json()) as any;
    expect(body.routines[0].unmanaged).toMatchObject([
      { position: 2, templateId: "TPL-FACE", title: "Face Pull", why: "noRange" },
      { position: 3, templateId: "TPL-HAM", title: "Hammer Curl", why: "noWeight", changeWithDefaultRange: null },
    ]);
  });

  it("returning users see their saved switches as enabledByDefault (I3)", async () => {
    const h = fakeHevyWorld({ routines: [pullRoutine(), legRoutine()], workouts: [pullWorkout(), legWorkout()] });
    restore = h.restore;
    await env.DB.prepare("INSERT INTO managed_routines (hevy_user_id, routine_id, enabled) VALUES (?, 'r-pull-1', 0)").bind(USER).run();
    await env.DB.prepare("INSERT INTO managed_routines (hevy_user_id, routine_id, enabled) VALUES (?, 'r-leg-1', 1)").bind(USER).run();
    const body = (await (await req("/api/welcome")).json()) as any;
    expect(body.routines.map((r: any) => [r.id, r.enabledByDefault])).toEqual([["r-pull-1", false], ["r-leg-1", true]]);
  });

  it("a routine new to a returning user is not pre-checked; first-time users get all checked", async () => {
    const h = fakeHevyWorld({ routines: [pullRoutine(), legRoutine()], workouts: [pullWorkout(), legWorkout()] });
    restore = h.restore;
    const first = (await (await req("/api/welcome")).json()) as any;
    expect(first.routines.map((r: any) => r.enabledByDefault)).toEqual([true, true]);
    await env.DB.prepare("INSERT INTO managed_routines (hevy_user_id, routine_id, enabled) VALUES (?, 'r-pull-1', 1)").bind(USER).run();
    const again = (await (await req("/api/welcome")).json()) as any;
    expect(again.routines.map((r: any) => r.enabledByDefault)).toEqual([true, false]);
  });

  it("a routine without a workout has no changes", async () => {
    const h = fakeHevyWorld({ workouts: [] });
    restore = h.restore;
    const body = (await (await req("/api/welcome")).json()) as any;
    expect(body.routines[0].changes).toEqual([]);
  });

  it("Hevy 500 -> 503 try_again", async () => {
    const h = fakeHevyWorld({ failGet: 500 });
    restore = h.restore;
    const res = await req("/api/welcome");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "try_again" });
  });

  it("a revoked user -> 401 and the session cookie is cleared", async () => {
    const h = fakeHevyWorld({ tokenStatus: 400 });
    restore = h.restore;
    // Access token expired and Hevy's token endpoint rejects the refresh: the user revoked access.
    await env.DB.prepare("UPDATE users SET access_expires_at = 0").run();
    const res = await req("/api/welcome");
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie") ?? "").toContain("rack_session=;");
  });
});

describe("POST /api/welcome/turn-on", () => {
  it("changes only the chosen routine and enables only it", async () => {
    const h = fakeHevyWorld({ routines: [pullRoutine(), legRoutine()], workouts: [pullWorkout(), legWorkout()] });
    restore = h.restore;
    await req("/api/welcome");
    const res = await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-pull-1"], defaultRangeFor: [] } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({ routineId: "r-pull-1", status: "applied" });

    const p = puts(h.calls);
    expect(p).toHaveLength(1);
    expect(p[0].url).toContain("/routines/r-pull-1");
    expect(h.routines.get("r-pull-1")!.exercises[0].sets.map((s) => s.weight_kg)).toEqual([59, 59, 59]);
    expect(h.routines.get("r-leg-1")!.exercises[0].sets.map((s) => s.weight_kg)).toEqual([52, 52, 52]);
    const rows = await env.DB.prepare("SELECT routine_id, enabled FROM managed_routines ORDER BY routine_id").all();
    expect(rows.results).toEqual([{ routine_id: "r-pull-1", enabled: 1 }]);
    const card = await env.DB.prepare("SELECT applied_at FROM changes WHERE hevy_user_id = ?").bind(USER).first<{ applied_at: number }>();
    expect(card!.applied_at).toEqual(expect.any(Number));
  });

  it("disables routines that were enabled but are no longer chosen", async () => {
    const h = fakeHevyWorld({ routines: [pullRoutine(), legRoutine()], workouts: [pullWorkout(), legWorkout()] });
    restore = h.restore;
    await req("/api/welcome");
    await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-pull-1", "r-leg-1"], defaultRangeFor: [] } });
    await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-leg-1"], defaultRangeFor: [] } });
    const rows = await env.DB.prepare("SELECT routine_id, enabled FROM managed_routines ORDER BY routine_id").all();
    expect(rows.results).toEqual([{ routine_id: "r-leg-1", enabled: 1 }, { routine_id: "r-pull-1", enabled: 0 }]);
  });

  it("repeating turn-on does not change the routine twice (resumes from the card)", async () => {
    const h = fakeHevyWorld();
    restore = h.restore;
    await req("/api/welcome");
    const body = { routineIds: ["r-pull-1"], defaultRangeFor: [] };
    await req("/api/welcome/turn-on", { method: "POST", body });
    const n = puts(h.calls).length;
    const res = (await (await req("/api/welcome/turn-on", { method: "POST", body })).json()) as any;
    expect(res.results[0].status).toBe("applied");
    expect(puts(h.calls)).toHaveLength(n);
    expect(await count("changes")).toBe(1);
    expect(h.routines.get("r-pull-1")!.exercises[0].sets.map((s) => s.weight_kg)).toEqual([59, 59, 59]);
  });

  it("sets 8–12 on exercises without a range, then progresses them", async () => {
    const r = pullRoutine();
    r.exercises[2].sets.forEach((s) => (s.rep_range = null)); // Face Pull, 25 kg
    const h = fakeHevyWorld({ routines: [r] });
    restore = h.restore;
    await req("/api/welcome");
    const res = await req("/api/welcome/turn-on", {
      method: "POST",
      body: { routineIds: ["r-pull-1"], defaultRangeFor: [{ routineId: "r-pull-1", position: 2 }] },
    });
    expect(res.status).toBe(200);
    const face = h.routines.get("r-pull-1")!.exercises[2];
    expect(face.sets.map((s) => s.rep_range)).toEqual([{ start: 8, end: 12 }, { start: 8, end: 12 }]);
    expect(face.sets.map((s) => s.weight_kg)).toEqual([25, 25]);
    // Other exercises untouched apart from their normal progression.
    expect(h.routines.get("r-pull-1")!.exercises[0].sets.map((s) => s.weight_kg)).toEqual([59, 59, 59]);
    const base = await env.DB.prepare("SELECT base_lower, base_upper FROM progress_state WHERE position = 2").first();
    expect(base).toEqual({ base_lower: 8, base_upper: 12 });
  });

  it("a busy routine comes back as retry without failing the others", async () => {
    const h = fakeHevyWorld({ routines: [pullRoutine(), legRoutine()], workouts: [pullWorkout(), legWorkout()] });
    restore = h.restore;
    await req("/api/welcome");
    await env.DB.prepare(
      "INSERT INTO managed_routines (hevy_user_id, routine_id, enabled, last_workout_start, busy_until, busy_owner) VALUES (?, 'r-pull-1', 1, NULL, ?, 'someone')",
    ).bind(USER, Date.now() + 60_000).run();
    const res = await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-pull-1", "r-leg-1"], defaultRangeFor: [] } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.results.map((r: any) => [r.routineId, r.status])).toEqual([["r-pull-1", "retry"], ["r-leg-1", "applied"]]);
    expect(h.routines.get("r-pull-1")!.exercises[0].sets.map((s) => s.weight_kg)).toEqual([52, 52, 52]);
    expect(h.routines.get("r-leg-1")!.exercises[0].sets.map((s) => s.weight_kg)).toEqual([59, 59, 59]);
  });

  it("a routine without a workout is enabled and reports no_workout", async () => {
    const h = fakeHevyWorld({ workouts: [] });
    restore = h.restore;
    const body = (await (await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-pull-1"], defaultRangeFor: [] } })).json()) as any;
    expect(body.results[0]).toMatchObject({ routineId: "r-pull-1", status: "no_workout" });
    expect(puts(h.calls)).toHaveLength(0);
    expect(await count("managed_routines")).toBe(1);
  });

  it("an unknown routine id -> 404; a malformed body -> 400", async () => {
    const h = fakeHevyWorld();
    restore = h.restore;
    expect((await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["nope"], defaultRangeFor: [] } })).status).toBe(404);
    expect((await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: "r-pull-1" } })).status).toBe(400);
  });
});

describe("GET/PUT /api/routines", () => {
  it("lists Hevy routines with their enabled flag and toggles it", async () => {
    const h = fakeHevyWorld({ routines: [pullRoutine(), legRoutine()] });
    restore = h.restore;
    let body = (await (await req("/api/routines")).json()) as any;
    expect(body.routines).toMatchObject([
      { id: "r-pull-1", title: "Pull Day", enabled: false, unmanagedCount: 5 },
      { id: "r-leg-1", title: "Leg Day", enabled: false, unmanagedCount: 5 },
    ]);
    expect((await req("/api/routines", { method: "PUT", body: { routineId: "r-leg-1", enabled: true } })).status).toBe(200);
    body = (await (await req("/api/routines")).json()) as any;
    expect(body.routines[1].enabled).toBe(true);
    await req("/api/routines", { method: "PUT", body: { routineId: "r-leg-1", enabled: false } });
    body = (await (await req("/api/routines")).json()) as any;
    expect(body.routines[1].enabled).toBe(false);
    expect((await req("/api/routines", { method: "PUT", body: { routineId: "ghost", enabled: true } })).status).toBe(404);
    expect((await req("/api/routines", { method: "PUT", body: { routineId: "r-leg-1" } })).status).toBe(400);
  });
});

describe("fix round 1", () => {
  it("unmapped exercises are listed as noEquipment; welcome guesses only the missing templates and keeps edits", async () => {
    const h = fakeHevyWorld();
    restore = h.restore;
    await req("/api/welcome");
    await env.DB.prepare("UPDATE equipment SET name = 'My cables' WHERE hevy_user_id = ? AND name LIKE 'Cable%'").bind(USER).run();
    await env.DB.prepare("DELETE FROM exercise_equipment WHERE hevy_user_id = ? AND exercise_template_id = 'TPL-HAM'").bind(USER).run();
    // Hammer Curl is unmapped now: welcome guesses it again (reusing the existing dumbbells row), nothing else is touched.
    const before = h.calls.length;
    const body = (await (await req("/api/welcome")).json()) as any;
    const fetched = h.calls.slice(before).filter((c) => c.url.includes("exercise_templates")).map((c) => c.url.split("/").pop());
    expect(fetched).toEqual(["TPL-HAM"]);
    expect(body.routines[0].unmanaged).toEqual([]);
    expect(body.equipment.some((e: any) => e.name === "My cables")).toBe(true);
    expect(body.equipment.find((e: any) => e.templateIds.includes("TPL-HAM")).name).toBe("Dumbbells");
  });

  it("a template deleted in Hevy shows up as noEquipment and is not refetched forever", async () => {
    const r = pullRoutine();
    r.exercises[3].exercise_template_id = "TPL-GONE";
    const h = fakeHevyWorld({ routines: [r] });
    restore = h.restore;
    const body = (await (await req("/api/welcome")).json()) as any;
    expect(body.status).toBe("ready");
    expect(body.routines[0].unmanaged).toMatchObject([{ position: 3, templateId: "TPL-GONE", why: "noEquipment" }]);
    const before = h.calls.length;
    const again = (await (await req("/api/welcome")).json()) as any;
    expect(again.status).toBe("ready");
    expect(again.routines[0].unmanaged).toMatchObject([{ templateId: "TPL-GONE", why: "noEquipment" }]);
    expect(h.calls.slice(before).filter((c) => /exercise_(templates|history)/.test(c.url))).toHaveLength(0);
  });

  it("GET /api/routines reports unmanagedCount", async () => {
    const r = pullRoutine();
    r.exercises[2].sets.forEach((s) => (s.rep_range = null));
    const h = fakeHevyWorld({ routines: [r] });
    restore = h.restore;
    await req("/api/welcome");
    const body = (await (await req("/api/routines")).json()) as any;
    expect(body.routines[0]).toMatchObject({ id: "r-pull-1", unmanagedCount: 1 });
  });

  it("the preview of a no-range exercise equals what Turn on then does", async () => {
    const r = pullRoutine();
    r.exercises[2].sets.forEach((s) => (s.rep_range = null)); // Face Pull 25 kg, done 1 set of 15
    const w = pullWorkout();
    w.exercises[2].sets = [0, 1].map((i) => ({ ...w.exercises[2].sets[0], index: i, reps: 12 }));
    const h = fakeHevyWorld({ routines: [r], workouts: [w] });
    restore = h.restore;
    const welcome = (await (await req("/api/welcome")).json()) as any;
    const entry = welcome.routines[0].unmanaged.find((u: any) => u.position === 2);
    expect(entry.why).toBe("noRange");
    expect(entry.changeWithDefaultRange).toMatchObject({ position: 2, templateId: "TPL-FACE" });
    const res = (await (await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-pull-1"], defaultRangeFor: [{ routineId: "r-pull-1", position: 2 }] } })).json()) as any;
    const done = res.results[0].changes.find((c: any) => c.position === 2);
    expect(done).toEqual(entry.changeWithDefaultRange);
  });

  it("welcome after turn-on returns the card's items with alreadyApplied", async () => {
    const h = fakeHevyWorld();
    restore = h.restore;
    await req("/api/welcome");
    await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-pull-1"], defaultRangeFor: [] } });
    const body = (await (await req("/api/welcome")).json()) as any;
    expect(body.routines[0].alreadyApplied).toBe(true);
    expect(body.routines[0].changes.find((c: any) => c.templateId === "TPL-LAT").reason).toMatchObject({ kind: "increaseWeight", to: 59000 });
  });

  it("a D1 failure in the session check is 503, not 401", async () => {
    const real = env.DB;
    const broken = { prepare: () => { throw new Error("d1 down"); } } as unknown as D1Database;
    const { api } = await import("../../src/api/routes");
    const res = await api.request("/me", { headers: { cookie: "rack_session=sess-api" } }, { ...env, DB: broken });
    expect(res.status).toBe(503);
    expect(env.DB).toBe(real);
  });
});

describe("turn-on with default ranges for many routines", () => {
  it("6 routines with defaultRangeFor finish within 3 calls (2 per call); a 4th call only reads routines and workouts", async () => {
    const routines: HevyRoutine[] = [];
    const workouts: HevyWorkout[] = [];
    for (let i = 0; i < 6; i++) {
      const r = clone(pullRoutine());
      r.id = `r-${i}`;
      r.exercises[2].sets.forEach((s) => (s.rep_range = null));
      routines.push(r);
      const w = clone(pullWorkout());
      w.id = `w-${i}`;
      w.routine_id = r.id;
      workouts.push(w);
    }
    const h = fakeHevyWorld({ routines, workouts });
    restore = h.restore;
    await req("/api/welcome");
    const body = { routineIds: routines.map((r) => r.id), defaultRangeFor: routines.map((r) => ({ routineId: r.id, position: 2 })) };
    const call = async () => ((await (await req("/api/welcome/turn-on", { method: "POST", body })).json()) as any).results.map((r: any) => r.status);
    expect(await call()).toEqual(["applied", "applied", "retry", "retry", "retry", "retry"]);
    expect(await call()).toEqual(["applied", "applied", "applied", "applied", "retry", "retry"]);
    expect(await call()).toEqual(Array(6).fill("applied"));
    const before = h.calls.length;
    expect(await call()).toEqual(Array(6).fill("applied"));
    const extra = h.calls.slice(before).filter((c) => !/\/v1\/(routines|workouts)\?/.test(c.url));
    expect(extra).toHaveLength(0);
    for (const r of h.routines.values()) expect(r.exercises[2].sets[0].rep_range).toEqual({ start: 8, end: 12 });
  });
});

describe("resumable welcome (Workers free plan)", () => {
  function bigWorld() {
    const routines: HevyRoutine[] = [];
    let n = 0;
    for (let i = 0; i < 5; i++) {
      const r = clone(pullRoutine());
      r.id = `r-big-${i}`;
      r.title = `Big ${i}`;
      r.exercises = Array.from({ length: 9 }, () => {
        const ex = clone(pullRoutine().exercises[0]);
        ex.exercise_template_id = `TPL-N${n++}`;
        ex.title = `Ex ${n}`;
        return ex;
      });
      routines.push(r);
    }
    return fakeHevyWorld({ routines, workouts: [] });
  }

  it("45 templates take 3 budget-sized calls, none exceeds 45 fetches", async () => {
    const h = bigWorld();
    restore = h.restore;
    const seen: any[] = [];
    for (let i = 0; i < 3; i++) {
      const before = h.calls.length;
      const body = (await (await req("/api/welcome")).json()) as any;
      expect(h.calls.length - before, `call ${i}`).toBeLessThanOrEqual(45);
      seen.push(body);
    }
    expect(seen[0]).toMatchObject({ status: "reading", total: 45 });
    expect(seen[0].done).toBeGreaterThanOrEqual(15);
    expect(seen[1]).toMatchObject({ status: "reading", total: 45 });
    expect(seen[1].done).toBeGreaterThan(seen[0].done);
    expect(seen[2].status).toBe("ready");
    expect(seen[2].routines).toHaveLength(5);
    expect(await count("exercise_equipment")).toBe(45);
    expect(await count("welcome_cache")).toBe(0);
    // Every template was read exactly once across the three calls.
    expect(getsOf(h.calls, "exercise_templates")).toHaveLength(45);
  });

  it("turn-on handles 2 routines per call, the rest come back as retry", async () => {
    const routines: HevyRoutine[] = [];
    const workouts: HevyWorkout[] = [];
    for (let i = 0; i < 6; i++) {
      const r = clone(pullRoutine());
      r.id = `r-${i}`;
      routines.push(r);
      const w = clone(pullWorkout());
      w.id = `w-${i}`;
      w.routine_id = r.id;
      workouts.push(w);
    }
    const h = fakeHevyWorld({ routines, workouts });
    restore = h.restore;
    await req("/api/welcome");
    const ids = routines.map((r) => r.id);
    const first = (await (await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ids, defaultRangeFor: [] } })).json()) as any;
    expect(first.results.map((r: any) => r.status)).toEqual(["applied", "applied", "retry", "retry", "retry", "retry"]);
    expect(puts(h.calls)).toHaveLength(2);
    await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ids, defaultRangeFor: [] } });
    const second = (await (await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ids, defaultRangeFor: [] } })).json()) as any;
    expect(second.results.map((r: any) => r.status)).toEqual(Array(6).fill("applied"));
    expect(puts(h.calls)).toHaveLength(6);
  });
});
