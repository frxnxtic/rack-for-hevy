import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { deleteUser } from "../../src/db/repo";
import { processWorkout } from "../../src/jobs/processWorkout";
import { json } from "../helpers";
import { USER, fakeHevy, routine, seedWorld, workout } from "./setup";
import { USER as API_USER, TABLES, fakeHevyWorld, req, seedApi } from "../api/setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

async function rowsOf(user: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of TABLES) {
    const n = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE hevy_user_id = ?`).bind(user).first<{ n: number }>())!.n;
    if (n > 0) out[t] = n;
  }
  return out;
}

describe("Disconnect while a job is running (M4)", () => {
  it("processing: the final batch does not recreate rows of a user deleted during the PUT", async () => {
    await seedWorld();
    const h = fakeHevy(workout(), routine(), (url, method) => {
      if (method !== "PUT") return null;
      return (async () => {
        await deleteUser(env, USER);
        return json({ routine: routine() });
      })() as unknown as Response;
    });
    restore = h.restore;
    await processWorkout(env, USER, "w-pull-1");
    expect(await rowsOf(USER)).toEqual({});
  });

  it("welcome: cached template reads are not written for a user deleted meanwhile", async () => {
    await seedApi();
    const world = fakeHevyWorld();
    let deleted = false;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const res = await orig(i, init);
      if (!deleted && String(i instanceof Request ? i.url : i).includes("/exercise_history/")) {
        deleted = true;
        await deleteUser(env, API_USER);
      }
      return res;
    }) as typeof fetch;
    restore = () => {
      globalThis.fetch = orig;
      world.restore();
    };
    await req("/api/welcome");
    expect(await rowsOf(API_USER)).toEqual({});
  });
});
