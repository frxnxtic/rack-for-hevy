import type { Env } from "../env";
import { deleteUser, getUser } from "../db/repo";
import { decrypt, encrypt } from "./crypto";

export class RevokedError extends Error {
  constructor() {
    super("Hevy access revoked");
    this.name = "RevokedError";
  }
}

const REFRESH_MARGIN_MS = 60_000;
const LEASE_MS = 15_000;
const POLL_MS = 200;
const WAIT_MS = 5_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Returns a usable access token. Refreshes (one at a time per user, via a lease in
 * users.refresh_lock_until) when fewer than 60 s remain. `rejected` is a token the API just
 * refused with 401: it is treated as unusable even if the clock says it is fresh.
 */
export async function getAccessToken(env: Env, userId: string, rejected?: string): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const fresh = await readFresh(env, userId, rejected);
    if (fresh) return fresh;

    const now = Date.now();
    const res = await env.DB.prepare(
      `UPDATE users SET refresh_lock_until = ?
       WHERE hevy_user_id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)`,
    )
      .bind(now + LEASE_MS, userId, now)
      .run();
    if (res.meta.changes === 1) return refreshHoldingLease(env, userId, rejected);

    if (Date.now() >= deadline) throw new Error("Timed out waiting for token refresh");
    await sleep(POLL_MS);
  }
}

/** Fresh stored token, or null if a refresh is needed. Throws RevokedError if the user is gone. */
async function readFresh(env: Env, userId: string, rejected?: string): Promise<string | null> {
  const row = await getUser(env, userId);
  if (!row || !row.access_enc || !row.refresh_enc) throw new RevokedError();
  if ((row.access_expires_at ?? 0) - Date.now() < REFRESH_MARGIN_MS) return null;
  const access = await decrypt(row.access_enc, env.TOKEN_KEY);
  return access === rejected ? null : access;
}

async function refreshHoldingLease(env: Env, userId: string, rejected?: string): Promise<string> {
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await env.DB.prepare("UPDATE users SET refresh_lock_until = NULL WHERE hevy_user_id = ?").bind(userId).run();
  };
  try {
    // Someone may have refreshed between our read and winning the lease.
    const again = await readFresh(env, userId, rejected);
    if (again) return again;

    const row = await getUser(env, userId);
    if (!row?.refresh_enc) throw new RevokedError();
    const refreshToken = await decrypt(row.refresh_enc, env.TOKEN_KEY);

    const res = await fetch("https://hevy.com/api/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: env.HEVY_CLIENT_ID,
        client_secret: env.HEVY_CLIENT_SECRET,
      }),
    });
    if (res.status === 400 || res.status === 401) {
      await deleteUser(env, userId);
      released = true; // the row is gone
      throw new RevokedError();
    }
    if (!res.ok) throw new Error(`Hevy token endpoint returned ${res.status}`);

    const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!data.access_token || !data.refresh_token) throw new Error("Malformed token response");

    // New refresh token is persisted (with the access token) before the access token is returned.
    await env.DB.prepare(
      `UPDATE users SET access_enc = ?, refresh_enc = ?, access_expires_at = ?, refresh_lock_until = NULL
       WHERE hevy_user_id = ?`,
    )
      .bind(
        await encrypt(data.access_token, env.TOKEN_KEY),
        await encrypt(data.refresh_token, env.TOKEN_KEY),
        Date.now() + (data.expires_in ?? 3600) * 1000,
        userId,
      )
      .run();
    released = true;
    return data.access_token;
  } finally {
    await release();
  }
}
