import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { decrypt } from "../../src/auth/crypto";
import { getAccessToken, RefreshUnavailableError, RevokedError } from "../../src/auth/tokens";
import { json, seedUser, stubFetch } from "../helpers";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const tokenCalls = (calls: { url: string; body: string }[]) => calls.filter((c) => c.url === "https://hevy.com/api/token");

describe("getAccessToken", () => {
  it("returns the stored token without network when it is fresh", async () => {
    const uid = await seedUser({ access: "fresh-access", expiresAt: Date.now() + 600_000 });
    const s = stubFetch(() => json({}, 500));
    restore = s.restore;
    expect(await getAccessToken(env, uid)).toBe("fresh-access");
    expect(s.calls).toHaveLength(0);
  });

  it("refreshes when < 60 s remain, saving the new refresh token encrypted", async () => {
    const uid = await seedUser({ expiresAt: Date.now() + 30_000, refresh: "r-old" });
    const s = stubFetch(() => json({ access_token: "a-new", refresh_token: "r-new", expires_in: 3600 }));
    restore = s.restore;
    expect(await getAccessToken(env, uid)).toBe("a-new");
    const form = new URLSearchParams(tokenCalls(s.calls)[0]!.body);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("r-old");
    expect(form.get("client_id")).toBe("test-client-id");
    expect(form.get("client_secret")).toBe("test-client-secret");
    const row = await env.DB.prepare("SELECT * FROM users WHERE hevy_user_id = ?").bind(uid).first<any>();
    expect(await decrypt(row.refresh_enc, env.TOKEN_KEY)).toBe("r-new");
    expect(await decrypt(row.access_enc, env.TOKEN_KEY)).toBe("a-new");
    expect(row.refresh_enc).not.toContain("r-new");
    expect(row.refresh_lock_until).toBeNull();
    expect(row.access_expires_at).toBeGreaterThan(Date.now() + 3_000_000);
  });

  it("two parallel callers with an expired token cause exactly one refresh", async () => {
    const uid = await seedUser({});
    const s = stubFetch(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return json({ access_token: "a-new", refresh_token: "r-new", expires_in: 3600 });
    });
    restore = s.restore;
    const [a, b] = await Promise.all([getAccessToken(env, uid), getAccessToken(env, uid)]);
    expect(a).toBe("a-new");
    expect(b).toBe("a-new");
    expect(tokenCalls(s.calls)).toHaveLength(1);
  });

  it("a loser waits for a lease held by someone else and picks up the new token", async () => {
    const uid = await seedUser({ lockUntil: Date.now() + 15_000 });
    const s = stubFetch(() => json({}, 500));
    restore = s.restore;
    const timer = setTimeout(async () => {
      const { encrypt } = await import("../../src/auth/crypto");
      await env.DB.prepare(
        "UPDATE users SET access_enc = ?, access_expires_at = ?, refresh_lock_until = NULL WHERE hevy_user_id = ?",
      )
        .bind(await encrypt("a-by-other", env.TOKEN_KEY), Date.now() + 3_600_000, uid)
        .run();
    }, 450);
    try {
      expect(await getAccessToken(env, uid)).toBe("a-by-other");
      expect(tokenCalls(s.calls)).toHaveLength(0);
    } finally {
      clearTimeout(timer);
    }
  });

  it("takes over an expired lease", async () => {
    const uid = await seedUser({ lockUntil: Date.now() - 1 });
    const s = stubFetch(() => json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }));
    restore = s.restore;
    expect(await getAccessToken(env, uid)).toBe("a2");
  });

  for (const status of [400, 401]) {
    it(`refresh rejected with ${status} deletes the user's rows and throws RevokedError`, async () => {
      const uid = await seedUser({});
      await env.DB.batch([
        env.DB.prepare("INSERT INTO sessions (id, hevy_user_id, expires_at) VALUES ('s1', ?, 1)").bind(uid),
        env.DB.prepare("INSERT INTO equipment (id, hevy_user_id, name, spec_json) VALUES ('e1', ?, 'x', '{}')").bind(uid),
        env.DB.prepare("INSERT INTO exercise_equipment (hevy_user_id, exercise_template_id, equipment_id) VALUES (?, 't', 'e1')").bind(uid),
        env.DB.prepare("INSERT INTO managed_routines (hevy_user_id, routine_id, enabled, last_workout_start) VALUES (?, 'r', 1, NULL)").bind(uid),
        env.DB.prepare("INSERT INTO progress_state VALUES (?, 'r', 0, 't', 1, 2, 0, 0)").bind(uid),
        env.DB.prepare("INSERT INTO events (workout_id, hevy_user_id, status, attempts, received_at) VALUES ('w', ?, 'done', 0, 1)").bind(uid),
        env.DB.prepare("INSERT INTO changes (id, hevy_user_id, routine_id, workout_id, created_at, items_json, undone_at) VALUES ('c', ?, 'r', 'w', 1, '[]', NULL)").bind(uid),
      ]);
      const s = stubFetch(() => json({ error: "invalid_grant" }, status));
      restore = s.restore;
      await expect(getAccessToken(env, uid)).rejects.toBeInstanceOf(RevokedError);
      for (const t of ["users", "sessions", "equipment", "exercise_equipment", "managed_routines", "progress_state", "events", "changes"]) {
        const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE hevy_user_id = ?`).bind(uid).first<{ n: number }>();
        expect(r!.n, t).toBe(0);
      }
    });
  }

  it("throws RevokedError for an unknown user", async () => {
    await expect(getAccessToken(env, "nobody")).rejects.toBeInstanceOf(RevokedError);
  });

  it("a transient refresh failure (500) keeps the user and releases the lease", async () => {
    const uid = await seedUser({});
    const s = stubFetch(() => json({}, 500));
    restore = s.restore;
    await expect(getAccessToken(env, uid)).rejects.not.toBeInstanceOf(RevokedError);
    const row = await env.DB.prepare("SELECT refresh_lock_until FROM users WHERE hevy_user_id = ?").bind(uid).first<any>();
    expect(row.refresh_lock_until).toBeNull();
  });

  it("a refresh timeout keeps the user and releases the lease (retryable error)", async () => {
    const uid = await seedUser({});
    const s = stubFetch(() => {
      throw new DOMException("timed out", "TimeoutError");
    });
    restore = s.restore;
    await expect(getAccessToken(env, uid)).rejects.toBeInstanceOf(RefreshUnavailableError);
    const row = await env.DB.prepare("SELECT * FROM users WHERE hevy_user_id = ?").bind(uid).first<any>();
    expect(row).not.toBeNull();
    expect(row.refresh_lock_until).toBeNull();
    expect(row.refresh_lock_owner).toBeNull();
  });

  it("a stalled refresh overtaken after lease expiry does not delete the user and ends with the latest tokens", async () => {
    const uid = await seedUser({ refresh: "R1" });
    let gate!: () => void;
    const held = new Promise<void>((r) => (gate = r));
    let n = 0;
    const s = stubFetch(async () => {
      n++;
      if (n === 1) {
        await held; // A stalls
        return json({ access_token: "A2", refresh_token: "R2", expires_in: 3600 });
      }
      // B presents R1, which Hevy already rotated once A completes.
      await new Promise((r) => setTimeout(r, 150));
      return json({ error: "invalid_grant" }, 400);
    });
    restore = s.restore;
    const a = getAccessToken(env, uid);
    await new Promise((r) => setTimeout(r, 50));
    // Simulate lease expiry while A is still stalled.
    await env.DB.prepare("UPDATE users SET refresh_lock_until = ? WHERE hevy_user_id = ?").bind(Date.now() - 1, uid).run();
    const b = getAccessToken(env, uid);
    await new Promise((r) => setTimeout(r, 50));
    gate();
    expect(await a).toBe("A2");
    expect(await b).toBe("A2");
    const row = await env.DB.prepare("SELECT * FROM users WHERE hevy_user_id = ?").bind(uid).first<any>();
    expect(row).not.toBeNull();
    expect(await decrypt(row.refresh_enc, env.TOKEN_KEY)).toBe("R2");
    expect(await decrypt(row.access_enc, env.TOKEN_KEY)).toBe("A2");
    expect(row.refresh_lock_until).toBeNull();
  });
});
