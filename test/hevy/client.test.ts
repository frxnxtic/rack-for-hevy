import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { HevyClient, HevyApiError, RateLimitedError } from "../../src/hevy/client";
import { RevokedError } from "../../src/auth/tokens";
import { json, seedUser, stubFetch } from "../helpers";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});
const fresh = () => Date.now() + 3_600_000;

describe("HevyClient", () => {
  it("sends the bearer token and unwraps responses", async () => {
    const uid = await seedUser({ access: "tok", expiresAt: fresh() });
    const s = stubFetch((c) =>
      c.url.includes("/v1/routines/r1") ? json({ routine: { id: "r1", title: "T" } }) : json({}, 404),
    );
    restore = s.restore;
    const routine = await new HevyClient(env, uid).getRoutine("r1");
    expect(routine.id).toBe("r1");
    expect(s.calls[0]!.url).toBe("https://api.hevyapp.com/v1/routines/r1");
    expect(s.calls[0]!.headers.get("authorization")).toBe("Bearer tok");
  });

  it("builds query strings for workouts and exercise history", async () => {
    const uid = await seedUser({ expiresAt: fresh() });
    const s = stubFetch((c) =>
      c.url.includes("/v1/workouts?") ? json({ page: 2, page_count: 3, workouts: [] }) : json({ exercise_history: [] }),
    );
    restore = s.restore;
    const client = new HevyClient(env, uid);
    const w = await client.getWorkouts(2);
    expect(w.page_count).toBe(3);
    expect(await client.getExerciseHistory("t1", "2026-01-01T00:00:00Z")).toEqual([]);
    expect(s.calls[0]!.url).toBe("https://api.hevyapp.com/v1/workouts?page=2&pageSize=10");
    expect(s.calls[1]!.url).toBe(
      "https://api.hevyapp.com/v1/exercise_history/t1?start_date=2026-01-01T00%3A00%3A00Z",
    );
  });

  it("getRoutines follows pagination", async () => {
    const uid = await seedUser({ expiresAt: fresh() });
    const s = stubFetch((c) => {
      const page = Number(new URL(c.url).searchParams.get("page"));
      return json({ page, page_count: 2, routines: [{ id: `r${page}` }] });
    });
    restore = s.restore;
    const all = await new HevyClient(env, uid).getRoutines();
    expect(all.map((r) => r.id)).toEqual(["r1", "r2"]);
  });

  it("getRoutines terminates when page_count is missing (empty page) and caps pages", async () => {
    const uid = await seedUser({ expiresAt: fresh() });
    let s = stubFetch((c) => {
      const page = Number(new URL(c.url).searchParams.get("page"));
      return json({ routines: page === 1 ? [{ id: "r1" }] : [] });
    });
    restore = s.restore;
    expect((await new HevyClient(env, uid).getRoutines()).map((r) => r.id)).toEqual(["r1"]);
    s.restore();
    s = stubFetch((c) => json({ page_count: "bogus", routines: [{ id: c.url }] }));
    restore = s.restore;
    expect(await new HevyClient(env, uid).getRoutines()).toHaveLength(1);
    s.restore();
    s = stubFetch((c) => json({ page_count: 9999, routines: [{ id: c.url }] }));
    restore = s.restore;
    expect(await new HevyClient(env, uid).getRoutines()).toHaveLength(50);
  });

  it("API requests carry an abort signal", async () => {
    const uid = await seedUser({ expiresAt: fresh() });
    let signal: AbortSignal | undefined;
    const original = globalThis.fetch;
    globalThis.fetch = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return json({ id: "w1" });
    }) as typeof fetch;
    restore = () => void (globalThis.fetch = original);
    await new HevyClient(env, uid).getWorkout("w1");
    expect(signal).toBeDefined();
  });

  it("putRoutine sends JSON body with PUT", async () => {
    const uid = await seedUser({ expiresAt: fresh() });
    const s = stubFetch(() => json({ routine: { id: "r1" } }));
    restore = s.restore;
    await new HevyClient(env, uid).putRoutine("r1", { routine: { title: "T", folder_id: null, exercises: [] } });
    expect(s.calls[0]!.method).toBe("PUT");
    expect(s.calls[0]!.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(s.calls[0]!.body).routine.title).toBe("T");
  });

  it("429 throws RateLimitedError", async () => {
    const uid = await seedUser({ expiresAt: fresh() });
    const s = stubFetch(() => new Response("slow down", { status: 429, headers: { "retry-after": "12" } }));
    restore = s.restore;
    const err = await new HevyClient(env, uid).getWorkout("w1").catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfterSeconds).toBe(12);
  });

  it("other errors throw HevyApiError with status only (no body, no token)", async () => {
    const uid = await seedUser({ access: "tok-secret", expiresAt: fresh() });
    const s = stubFetch(() => new Response("leak tok-secret", { status: 500 }));
    restore = s.restore;
    const err = await new HevyClient(env, uid).getWorkout("w1").catch((e) => e);
    expect(err).toBeInstanceOf(HevyApiError);
    expect(err.status).toBe(500);
    expect(String(err.message)).not.toContain("tok-secret");
  });

  it("401 triggers one refresh and one retry with the new token", async () => {
    const uid = await seedUser({ access: "stale", expiresAt: fresh() });
    const s = stubFetch((c) => {
      if (c.url === "https://hevy.com/api/token")
        return json({ access_token: "renewed", refresh_token: "r2", expires_in: 3600 });
      return c.headers.get("authorization") === "Bearer renewed" ? json({ id: "w1" }) : json({}, 401);
    });
    restore = s.restore;
    const w = await new HevyClient(env, uid).getWorkout("w1");
    expect(w.id).toBe("w1");
    expect(s.calls.map((c) => c.url)).toEqual([
      "https://api.hevyapp.com/v1/workouts/w1",
      "https://hevy.com/api/token",
      "https://api.hevyapp.com/v1/workouts/w1",
    ]);
  });

  it("a second 401 after refresh throws RevokedError-free HevyApiError(401), no loop", async () => {
    const uid = await seedUser({ access: "stale", expiresAt: fresh() });
    const s = stubFetch((c) =>
      c.url === "https://hevy.com/api/token"
        ? json({ access_token: "renewed", refresh_token: "r2", expires_in: 3600 })
        : json({}, 401),
    );
    restore = s.restore;
    const err = await new HevyClient(env, uid).getWorkout("w1").catch((e) => e);
    expect(err).toBeInstanceOf(HevyApiError);
    expect(err.status).toBe(401);
    expect(s.calls.filter((c) => c.url.includes("api.hevyapp.com"))).toHaveLength(2);
  });

  it("401 followed by refresh rejection deletes the user (RevokedError)", async () => {
    const uid = await seedUser({ expiresAt: fresh() });
    const s = stubFetch((c) => (c.url === "https://hevy.com/api/token" ? json({}, 400) : json({}, 401)));
    restore = s.restore;
    await expect(new HevyClient(env, uid).getWorkout("w1")).rejects.toBeInstanceOf(RevokedError);
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE hevy_user_id = ?").bind(uid).first<any>();
    expect(r.n).toBe(0);
  });
});
