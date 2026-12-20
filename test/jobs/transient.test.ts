import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import type { Env } from "../../src/env";
import { getAccessToken } from "../../src/auth/tokens";
import { DbError } from "../../src/db/dbCall";
import { Budget, BudgetExhaustedError, countingD1, withBudget } from "../../src/budget";
import { HevyClient, NetworkError } from "../../src/hevy/client";
import { isTransient, processWorkout } from "../../src/jobs/processWorkout";
import { json, stubFetch } from "../helpers";
import { USER, fakeHevy, routine, seedWorld, workout } from "./setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const eventRow = () => env.DB.prepare("SELECT status, attempts FROM events WHERE workout_id = 'w-pull-1'").first<{ status: string; attempts: number }>();

describe("transient failures (Ruling J + I2 + C1e)", () => {
  it("a network failure (fetch TypeError) puts the event back as pending", async () => {
    await seedWorld();
    const h = stubFetch(() => {
      throw new TypeError("Network connection lost.");
    });
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("retry");
    expect(await eventRow()).toEqual({ status: "pending", attempts: 1 });
  });

  it("workerd's 'Too many subrequests' is transient, never failed", async () => {
    await seedWorld();
    const h = stubFetch(() => {
      throw new Error("Too many subrequests.");
    });
    restore = h.restore;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("retry");
    expect(await eventRow()).toEqual({ status: "pending", attempts: 1 });
    expect(isTransient(new NetworkError())).toBe(true);
    expect(isTransient(new BudgetExhaustedError())).toBe(true);
  });

  it("running out of the invocation budget mid-job retries the event instead of failing it", async () => {
    await seedWorld();
    const h = fakeHevy(workout(), routine());
    restore = h.restore;
    // 6 subrequests: claim, card lookup, token read, workout GET, managed row, lease... then out.
    const budgeted = withBudget(env, new Budget(6));
    expect(await processWorkout(budgeted, USER, "w-pull-1")).toBe("retry");
    expect(await eventRow()).toEqual({ status: "pending", attempts: 1 });
    expect(h.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("a D1 failure while reading the token is a DbError (transient)", async () => {
    await seedWorld();
    const broken = Object.create(env, {
      DB: { value: { prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error("D1_ERROR")), run: () => Promise.reject(new Error("D1_ERROR")) }) }) } },
    }) as Env;
    await expect(getAccessToken(broken, USER)).rejects.toBeInstanceOf(DbError);
  });

  it("HevyClient reads the token from D1 once and again only after a 401", async () => {
    await seedWorld();
    let d1 = 0;
    const counted = Object.create(env, { DB: { value: countingD1(env.DB, () => void d1++) } }) as Env;
    let reject = false;
    const h = stubFetch((c) => {
      if (c.url.includes("/api/token")) return json({ access_token: "acc2", refresh_token: "ref2", expires_in: 3600 });
      if (reject && c.headers.get("authorization") === "Bearer acc") return json({}, 401);
      return json({ routine: { id: "r1", title: "T", exercises: [] } });
    });
    restore = h.restore;
    const client = new HevyClient(counted, USER);
    await client.getRoutine("r1");
    await client.getRoutine("r1");
    await client.getRoutine("r1");
    expect(d1).toBe(1);
    reject = true;
    await client.getRoutine("r1"); // 401 -> token re-read (and refresh) -> retried with the new token
    const afterRefresh = d1;
    expect(afterRefresh).toBeGreaterThan(1);
    await client.getRoutine("r1");
    expect(d1).toBe(afterRefresh);
    expect(h.calls.at(-1)!.headers.get("authorization")).toBe("Bearer acc2");
  });
});
