import { afterEach, describe, expect, it } from "vitest";
import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { Env } from "../src/env";
import { countingD1 } from "../src/budget";
import { hmacHex } from "../src/auth/crypto";
import type { HevyRoutine, HevyWorkout } from "../src/hevy/types";
import { COOKIE, USER as API_USER, clone, fakeHevyWorld, pullRoutine, pullWorkout, seedApi } from "./api/setup";
import { USER as PROC_USER, fakeHevy, routine, seedWorld, workout } from "./jobs/setup";

/**
 * Ruling N: fetches + D1 queries (a batch counts once) per invocation must stay <= 45.
 * Each invocation runs against an env whose D1 is counted independently of the app's own budget.
 */
const LIMIT = 45;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

async function measure(calls: unknown[], run: (e: Env, ctx: ExecutionContext) => unknown) {
  let d1 = 0;
  const fetchesBefore = calls.length;
  const counted = Object.create(env, { DB: { value: countingD1(env.DB, () => void d1++) } }) as Env;
  const ctx = createExecutionContext();
  const out = await run(counted, ctx);
  await waitOnExecutionContext(ctx);
  const fetches = calls.length - fetchesBefore;
  return { out, d1, fetches, total: d1 + fetches };
}

const apiCall = (path: string, init: { method?: string; body?: unknown } = {}) => async (e: Env, ctx: ExecutionContext): Promise<Response> =>
  worker.fetch(
    new Request(`https://rack.test${path}`, {
      method: init.method ?? "GET",
      headers: { cookie: COOKIE, ...(init.body ? { "content-type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    }),
    e,
    ctx,
  );

/** `n` routines (ids r0..), each with `per` exercises on templates TPL-N<k> (unique across routines). */
function routinesWithTemplates(n: number, per: number): HevyRoutine[] {
  const base = pullRoutine();
  return Array.from({ length: n }, (_, i) => {
    const r = clone(base);
    r.id = `r${i}`;
    r.title = `Routine ${i}`;
    r.exercises = Array.from({ length: per }, (_, k) => ({ ...clone(base.exercises[0]), index: k, exercise_template_id: `TPL-N${i * per + k + 1}` }));
    return r;
  });
}

/** `n` copies of Pull Day with their own latest workout. */
function pullCopies(n: number): { routines: HevyRoutine[]; workouts: HevyWorkout[] } {
  const routines: HevyRoutine[] = [];
  const workouts: HevyWorkout[] = [];
  for (let i = 0; i < n; i++) {
    const r = pullRoutine();
    r.id = `r-copy-${i}`;
    r.title = `Copy ${i}`;
    routines.push(r);
    const w = pullWorkout();
    w.id = `w-copy-${i}`;
    w.routine_id = r.id;
    workouts.push(w);
  }
  return { routines, workouts };
}

const log: Record<string, number[]> = {};
const note = (path: string, n: number) => (log[path] ??= []).push(n);
afterEach(() => console.log(`subrequests ${JSON.stringify(log)}`));

describe("subrequest budget (Ruling N)", () => {
  it("first welcome with 45 templates: every call <= 45, progress is kept, ends ready", async () => {
    await seedApi();
    const h = fakeHevyWorld({ routines: routinesWithTemplates(5, 9), workouts: [] });
    restore = h.restore;
    let body: any;
    let lastDone = -1;
    for (let i = 0; i < 10; i++) {
      const m = await measure(h.calls, apiCall("/api/welcome"));
      note("welcome-first", m.total);
      expect(m.total).toBeLessThanOrEqual(LIMIT);
      body = await (m.out as Response).json();
      if (body.status === "ready") break;
      expect(body.status).toBe("reading");
      expect(body.total).toBe(45);
      expect(body.done).toBeGreaterThan(lastDone);
      lastDone = body.done;
    }
    expect(body.status).toBe("ready");
  });

  it("ready welcome with 8 routines <= 45", async () => {
    await seedApi();
    const world = pullCopies(8);
    const h = fakeHevyWorld(world);
    restore = h.restore;
    for (let i = 0; i < 5; i++) {
      const m = await measure(h.calls, apiCall("/api/welcome"));
      note("welcome-ready", m.total);
      expect(m.total).toBeLessThanOrEqual(LIMIT);
      const body = (await (m.out as Response).json()) as any;
      if (body.status === "ready") {
        expect(body.routines).toHaveLength(8);
        // A second ready call (gym already saved) is the steady state.
        const again = await measure(h.calls, apiCall("/api/welcome"));
        note("welcome-ready", again.total);
        expect(again.total).toBeLessThanOrEqual(LIMIT);
        return;
      }
    }
    throw new Error("welcome never became ready");
  });

  it("turn-on of 8 routines: every call <= 45, loops to a final answer for all", async () => {
    await seedApi();
    const world = pullCopies(8);
    const h = fakeHevyWorld(world);
    restore = h.restore;
    for (let i = 0; i < 5; i++) if (((await (await apiCall("/api/welcome")(env, createExecutionContext())).json()) as any).status === "ready") break;
    const ids = world.routines.map((r) => r.id);
    const final = new Map<string, string>();
    for (let round = 0; round < 10 && final.size < ids.length; round++) {
      const m = await measure(h.calls, apiCall("/api/welcome/turn-on", { method: "POST", body: { routineIds: ids, defaultRangeFor: [], settled: [...final.keys()] } }));
      note("turn-on", m.total);
      expect(m.total).toBeLessThanOrEqual(LIMIT);
      const body = (await (m.out as Response).json()) as any;
      for (const r of body.results) if (r.status !== "retry") final.set(r.routineId, r.status);
    }
    expect([...final.values()]).toEqual(Array(8).fill("applied"));
  });

  it("webhook (request + background processing) <= 45, also with a token refresh", async () => {
    for (const expired of [false, true]) {
      await seedWorld({ event: false });
      if (expired) await env.DB.prepare("UPDATE users SET access_expires_at = 0").run();
      const h = fakeHevy(workout(), routine(), (url) =>
        url.includes("/api/token") ? new Response(JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 3600 })) : null,
      );
      restore = h.restore;
      const raw = JSON.stringify({ type: "workout.created", workoutId: "w-pull-1", userId: PROC_USER });
      const sig = "sha256=" + (await hmacHex(raw, "test-client-secret"));
      const m = await measure(h.calls, (e, ctx) =>
        worker.fetch(new Request("https://rack.test/hevy-webhook", { method: "POST", headers: { "Hevy-Signature": sig }, body: raw }), e, ctx),
      );
      note(expired ? "webhook-refresh" : "webhook", m.total);
      expect(m.total).toBeLessThanOrEqual(LIMIT);
      expect((await env.DB.prepare("SELECT status FROM events").first<{ status: string }>())!.status).toBe("done");
      h.restore();
    }
  });

  it("cron drain <= 45; events it does not reach keep their attempts", async () => {
    await seedWorld();
    const now = Date.now();
    for (let i = 2; i <= 8; i++) {
      await env.DB.prepare("INSERT INTO events (workout_id, hevy_user_id, status, attempts, received_at) VALUES (?, ?, 'pending', 0, ?)")
        .bind(`w-x${i}`, PROC_USER, now + i)
        .run();
    }
    for (let i = 0; i < 6; i++) {
      await env.DB.prepare("INSERT INTO events (workout_id, hevy_user_id, status, attempts, received_at, claimed_at) VALUES (?, ?, 'processing', 0, ?, 0)")
        .bind(`w-stale${i}`, PROC_USER, now + 100 + i)
        .run();
    }
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    const m = await measure(h.calls, async (e, ctx) => worker.scheduled!(createScheduledController({ cron: "*/5 * * * *" }), e, ctx));
    note("cron", m.total);
    expect(m.total).toBeLessThanOrEqual(LIMIT);
    const untouched = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE workout_id LIKE 'w-x%' AND status = 'pending' AND attempts = 0").first<{ n: number }>();
    expect(untouched!.n).toBeGreaterThan(0);
    expect((await env.DB.prepare("SELECT status FROM events WHERE workout_id = 'w-pull-1'").first<{ status: string }>())!.status).toBe("done");
    // At most RECLAIM_CAP (3) stale claims are put back per run.
    const reclaimed = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE workout_id LIKE 'w-stale%' AND status = 'pending'").first<{ n: number }>();
    expect(reclaimed!.n).toBe(3);
  });
});

void API_USER;
