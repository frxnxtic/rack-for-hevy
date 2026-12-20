import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Env } from "../env";
import { createSession, hasManagedRoutines, upsertUser } from "../db/repo";
import { getUserInfoWithToken } from "../hevy/client";
import { encrypt, randomToken, signValue, verifySigned } from "./crypto";

const STATE_COOKIE = "rack_oauth_state";
const SESSION_COOKIE = "rack_session";
const SESSION_SECONDS = 30 * 24 * 3600;

export const oauth = new Hono<{ Bindings: Env }>();

oauth.get("/start", async (c) => {
  const state = randomToken(24);
  setCookie(c, STATE_COOKIE, await signValue(state, c.env.SESSION_KEY), {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: 600,
    path: "/oauth",
  });
  const url = new URL("https://hevy.com/oauth/authorize");
  url.searchParams.set("client_id", c.env.HEVY_CLIENT_ID);
  url.searchParams.set("redirect_uri", `${c.env.APP_URL}/oauth/callback`);
  url.searchParams.set("state", state);
  return c.redirect(url.toString(), 302);
});

/** Every failure of the callback lands on the landing page, which explains it (`?error=1`). */
const FAILED = "/?error=1";

oauth.get("/callback", async (c) => {
  const expected = await verifySigned(getCookie(c, STATE_COOKIE), c.env.SESSION_KEY);
  const state = c.req.query("state");
  deleteCookie(c, STATE_COOKIE, { path: "/oauth", secure: true });
  if (!expected || !state || state !== expected) return c.redirect(FAILED, 302);

  const error = c.req.query("error");
  if (error === "access_denied") return c.redirect("/?denied=1", 302);
  if (error !== undefined) return c.redirect(FAILED, 302);
  const code = c.req.query("code");
  if (!code) return c.redirect(FAILED, 302);

  const tokenRes = await fetch("https://hevy.com/api/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: c.env.HEVY_CLIENT_ID,
      client_secret: c.env.HEVY_CLIENT_SECRET,
      redirect_uri: `${c.env.APP_URL}/oauth/callback`,
    }),
  }).catch(() => null);
  if (!tokenRes?.ok) return c.redirect(FAILED, 302);
  const tok = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    user_id?: string | number;
    username?: string;
  };
  if (!tok.access_token || !tok.refresh_token || !tok.user_id) return c.redirect(FAILED, 302);

  const userId = String(tok.user_id);
  let weightUnit = "kg";
  try {
    weightUnit = (await getUserInfoWithToken(tok.access_token)).weight_unit === "lbs" ? "lbs" : "kg";
  } catch {
    return c.redirect(FAILED, 302);
  }

  const sessionId = randomToken(32);
  let returning: boolean;
  try {
    await upsertUser(c.env, {
      userId,
      username: tok.username ?? "",
      weightUnit,
      accessEnc: await encrypt(tok.access_token, c.env.TOKEN_KEY),
      refreshEnc: await encrypt(tok.refresh_token, c.env.TOKEN_KEY),
      accessExpiresAt: Date.now() + (tok.expires_in ?? 3600) * 1000,
    });
    await createSession(c.env, sessionId, userId, Date.now() + SESSION_SECONDS * 1000);
    returning = await hasManagedRoutines(c.env, userId);
  } catch {
    return c.redirect(FAILED, 302);
  }
  setCookie(c, SESSION_COOKIE, sessionId, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: SESSION_SECONDS,
    path: "/",
  });
  // I3: returning users (any managed routine) go straight to their changes; first-timers to the welcome.
  return c.redirect(returning ? "/app" : "/app/welcome", 302);
});
