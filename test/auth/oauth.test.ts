import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import app from "../../src/index";
import { decrypt, hmacHex } from "../../src/auth/crypto";
import { json, stubFetch } from "../helpers";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const BASE = "https://rack.test";
const req = (path: string, cookie?: string) =>
  app.fetch(new Request(BASE + path, { headers: cookie ? { cookie } : {}, redirect: "manual" }), env);

async function start() {
  const res = await req("/oauth/start");
  const loc = new URL(res.headers.get("location")!);
  const setCookie = res.headers.get("set-cookie")!;
  return { res, loc, setCookie, cookie: setCookie.split(";")[0]!, state: loc.searchParams.get("state")! };
}

describe("GET /oauth/start", () => {
  it("redirects to Hevy with a signed state cookie", async () => {
    const { res, loc, setCookie, state } = await start();
    expect(res.status).toBe(302);
    expect(loc.origin + loc.pathname).toBe("https://hevy.com/oauth/authorize");
    expect(loc.searchParams.get("client_id")).toBe("test-client-id");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://rack.test/oauth/callback");
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Max-Age=600/i);
    expect(setCookie).toMatch(/Path=\/oauth/i);
    expect(setCookie).not.toContain("test-client-secret");
  });
});

describe("GET /oauth/callback", () => {
  it("rejects a wrong state with 400", async () => {
    const { cookie } = await start();
    const res = await req("/oauth/callback?code=c&state=wrong", cookie);
    expect(res.status).toBe(400);
  });
  it("rejects a missing cookie with 400", async () => {
    const { state } = await start();
    expect((await req(`/oauth/callback?code=c&state=${state}`)).status).toBe(400);
  });
  it("rejects a forged cookie signature with 400", async () => {
    const { state } = await start();
    const forged = `rack_oauth_state=${state}.${"0".repeat(64)}`;
    expect((await req(`/oauth/callback?code=c&state=${state}`, forged)).status).toBe(400);
  });
  it("access_denied redirects to /?denied=1 without calling Hevy", async () => {
    const { cookie, state } = await start();
    const s = stubFetch(() => json({}, 500));
    restore = s.restore;
    const res = await req(`/oauth/callback?error=access_denied&state=${state}`, cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?denied=1");
    expect(s.calls).toHaveLength(0);
  });

  it("exchanges the code, stores encrypted tokens, creates a session", async () => {
    await env.DB.prepare("DELETE FROM users").run();
    const { cookie, state } = await start();
    const s = stubFetch((c) => {
      if (c.url === "https://hevy.com/api/token")
        return json({ access_token: "ACC-123", refresh_token: "REF-456", expires_in: 3600, user_id: 12345, username: "lifter" });
      if (c.url === "https://api.hevyapp.com/v1/user/info")
        return json({ data: { id: "12345", username: "lifter", weight_unit: "lbs" } });
      return json({}, 404);
    });
    restore = s.restore;
    const res = await req(`/oauth/callback?code=the-code&state=${state}`, cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app/welcome");

    const form = new URLSearchParams(s.calls[0]!.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("the-code");
    expect(form.get("client_id")).toBe("test-client-id");
    expect(form.get("client_secret")).toBe("test-client-secret");
    expect(s.calls[1]!.headers.get("authorization")).toBe("Bearer ACC-123");

    const row = await env.DB.prepare("SELECT * FROM users WHERE hevy_user_id = '12345'").first<any>();
    expect(row.username).toBe("lifter");
    expect(row.weight_unit).toBe("lbs");
    expect(JSON.stringify(row)).not.toContain("ACC-123");
    expect(JSON.stringify(row)).not.toContain("REF-456");
    expect(await decrypt(row.access_enc, env.TOKEN_KEY)).toBe("ACC-123");
    expect(await decrypt(row.refresh_enc, env.TOKEN_KEY)).toBe("REF-456");
    expect(row.access_expires_at).toBeGreaterThan(Date.now() + 3_000_000);

    const sc = res.headers.get("set-cookie")!;
    expect(sc).toMatch(/rack_session=/);
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/Secure/i);
    expect(sc).toMatch(/SameSite=Lax/i);
    expect(sc).toMatch(/Max-Age=2592000/i);
    expect(sc).not.toContain("ACC-123");
    const sid = /rack_session=([^;]+)/.exec(sc)![1]!;
    const sess = await env.DB.prepare("SELECT * FROM sessions WHERE id = ?").bind(sid).first<any>();
    expect(sess.hevy_user_id).toBe("12345");
    expect(sess.expires_at).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });

  it("a failed code exchange returns 502 and creates nothing", async () => {
    await env.DB.prepare("DELETE FROM users").run();
    const { cookie, state } = await start();
    const s = stubFetch(() => json({ error: "invalid_grant" }, 400));
    restore = s.restore;
    const res = await req(`/oauth/callback?code=bad&state=${state}`, cookie);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("invalid_grant");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<any>();
    expect(n.n).toBe(0);
  });
});

it("hmacHex is stable HMAC-SHA256 hex", async () => {
  expect(await hmacHex("The quick brown fox jumps over the lazy dog", "key")).toBe(
    "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
  );
});
