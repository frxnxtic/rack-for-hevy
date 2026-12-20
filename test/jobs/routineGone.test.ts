import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { processWorkout } from "../../src/jobs/processWorkout";
import { ROUTINE_LEASE_MS } from "../../src/db/lease";
import { USER, fakeHevy, puts, routine, seedWorld, workout } from "./setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const status = () => env.DB.prepare("SELECT status FROM events WHERE workout_id = 'w-pull-1'").first<{ status: string }>().then((r) => r?.status);

describe("routine switched off while an event is processed", () => {
  it("the lease lasts 120 s", () => {
    expect(ROUTINE_LEASE_MS).toBe(120_000);
  });

  it("main path: RoutineGoneError settles the event as skipped, not failed", async () => {
    await seedWorld();
    // The managed row disappears between the enabled check and the lease.
    const h = fakeHevy(workout(), routine());
    const orig = globalThis.fetch;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const res = await orig(i, init);
      if (String(i instanceof Request ? i.url : i).endsWith("/workouts/w-pull-1")) {
        await env.DB.prepare("DELETE FROM managed_routines").run();
      }
      return res;
    }) as typeof fetch;
    restore = () => {
      globalThis.fetch = orig;
      h.restore();
    };
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("skipped");
    expect(await status()).toBe("skipped");
    expect(puts(h.calls)).toHaveLength(0);
  });

  it("resume path: RoutineGoneError settles the event as skipped, not failed", async () => {
    await seedWorld();
    await env.DB.prepare(
      "INSERT INTO changes (id, hevy_user_id, routine_id, workout_id, created_at, items_json, undone_at, applied_at) VALUES ('c1', ?, 'r-pull-1', 'w-pull-1', ?, '[]', NULL, NULL)",
    )
      .bind(USER, Date.now())
      .run();
    await env.DB.prepare("DELETE FROM managed_routines").run();
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("skipped");
    expect(await status()).toBe("skipped");
  });
});
