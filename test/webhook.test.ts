import { afterEach, describe, expect, it } from "vitest";
import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { hmacHex } from "../src/auth/crypto";
import { json } from "./helpers";
import { USER, fakeHevy, puts, routine, seedWorld, workout } from "./jobs/setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

async function deliver(body: unknown, signature?: string) {
  const raw = JSON.stringify(body);
  const sig = signature ?? "sha256=" + (await hmacHex(raw, "test-client-secret"));
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request("https://rack.test/hevy-webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "Hevy-Signature": sig },
      body: raw,
    }),
    env,
    ctx,
  );
  return { res, ctx };
}

const payload = { type: "workout.created", workoutId: "w-pull-1", userId: USER };
const events = () => env.DB.prepare("SELECT status, attempts FROM events").all<{ status: string; attempts: number }>();

describe("POST /hevy-webhook", () => {
  it("rejects a bad signature with 401 and records nothing", async () => {
    await seedWorld({ event: false });
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    const { res } = await deliver(payload, "sha256=" + "0".repeat(64));
    expect(res.status).toBe(401);
    expect((await events()).results).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
  });

  it("answers 200 at once and applies the workout in the background", async () => {
    await seedWorld({ event: false });
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    const { res, ctx } = await deliver(payload);
    expect(res.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(puts(h.calls)).toHaveLength(1);
    expect((await events()).results).toEqual([{ status: "done", attempts: 0 }]);
  });

  it("the same webhook three more times still PUTs exactly once", async () => {
    await seedWorld({ event: false });
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    for (let i = 0; i < 4; i++) {
      const { res, ctx } = await deliver(payload);
      expect(res.status).toBe(200);
      await waitOnExecutionContext(ctx);
    }
    expect(puts(h.calls)).toHaveLength(1);
  });

  it("numeric userId is normalised to a string", async () => {
    await seedWorld({ event: false });
    await env.DB.prepare("UPDATE users SET hevy_user_id = '12345'").run();
    await env.DB.prepare("UPDATE managed_routines SET hevy_user_id = '12345'").run();
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    const { res, ctx } = await deliver({ ...payload, userId: 12345 });
    expect(res.status).toBe(200);
    await waitOnExecutionContext(ctx);
    const row = await env.DB.prepare("SELECT hevy_user_id FROM events").first<{ hevy_user_id: string }>();
    expect(row?.hevy_user_id).toBe("12345");
  });

  it("unknown userId -> 200 and nothing", async () => {
    await seedWorld({ event: false });
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    const { res, ctx } = await deliver({ ...payload, userId: "nobody" });
    expect(res.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect((await events()).results).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
  });

  it("429 leaves the event pending; the cron retries it", async () => {
    await seedWorld({ event: false });
    let limited = true;
    const h = fakeHevy(workout(), routine(), () => (limited ? json({}, 429) : null));
    restore = h.restore;
    const { ctx } = await deliver(payload);
    await waitOnExecutionContext(ctx);
    expect((await events()).results).toEqual([{ status: "pending", attempts: 1 }]);

    limited = false;
    const cronCtx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: "*/5 * * * *" }), env, cronCtx);
    await waitOnExecutionContext(cronCtx);
    expect((await events()).results).toEqual([{ status: "done", attempts: 1 }]);
    expect(puts(h.calls)).toHaveLength(1);
  });

  it("the cron reclaims an event stuck in processing for over 10 minutes", async () => {
    await seedWorld({ event: false });
    await env.DB.prepare(
      "INSERT INTO events (workout_id, hevy_user_id, status, attempts, received_at, claimed_at) VALUES ('w-pull-1', ?, 'processing', 0, ?, ?)",
    )
      .bind(USER, Date.now() - 20 * 60_000, Date.now() - 11 * 60_000)
      .run();
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    const cronCtx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: "*/5 * * * *" }), env, cronCtx);
    await waitOnExecutionContext(cronCtx);
    expect((await events()).results).toEqual([{ status: "done", attempts: 1 }]);
    expect(puts(h.calls)).toHaveLength(1);
  });

  it("the cron leaves a fresh processing claim alone", async () => {
    await seedWorld({ event: false });
    await env.DB.prepare(
      "INSERT INTO events (workout_id, hevy_user_id, status, attempts, received_at, claimed_at) VALUES ('w-pull-1', ?, 'processing', 0, ?, ?)",
    )
      .bind(USER, Date.now(), Date.now() - 60_000)
      .run();
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    const cronCtx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: "*/5 * * * *" }), env, cronCtx);
    await waitOnExecutionContext(cronCtx);
    expect((await events()).results).toEqual([{ status: "processing", attempts: 0 }]);
    expect(h.calls).toHaveLength(0);
  });
});
