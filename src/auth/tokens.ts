import type { Env } from "../env";
import { chargeFetch, reserveEnv } from "../budget";
import { db } from "../db/dbCall";
import { deleteUser, getUser, type UserRow } from "../db/repo";
import { decrypt, encrypt, randomToken } from "./crypto";

/** Transient refresh failure (timeout, 5xx, malformed response): the user is kept; retry later. */
export class RefreshUnavailableError extends Error {
  constructor(detail: string) {
    super(`Token refresh unavailable: ${detail}`);
    this.name = "RefreshUnavailableError";
  }
}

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
// Must stay below LEASE_MS so a stalled refresh ends before its lease can be taken over.
const REFRESH_TIMEOUT_MS = 8_000;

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
    const owner = randomToken(16);
    const res = await db(
      env.DB.prepare(
        `UPDATE users SET refresh_lock_until = ?, refresh_lock_owner = ?
         WHERE hevy_user_id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)`,
      )
        .bind(now + LEASE_MS, owner, userId, now)
        .run(),
    );
    if (res.meta.changes === 1) return refreshHoldingLease(env, userId, owner, rejected);

    if (Date.now() >= deadline) throw new Error("Timed out waiting for token refresh");
    await sleep(POLL_MS);
  }
}

/** Fresh stored token, or null if a refresh is needed. Throws RevokedError if the user is gone. */
async function readFresh(env: Env, userId: string, rejected?: string): Promise<string | null> {
  return (await readRow(env, userId, rejected)).fresh;
}

async function readRow(env: Env, userId: string, rejected?: string): Promise<{ row: UserRow & { refresh_enc: string }; fresh: string | null }> {
  const row = await db(getUser(env, userId));
  if (!row || !row.access_enc || !row.refresh_enc) throw new RevokedError();
  const r = row as UserRow & { refresh_enc: string };
  if ((row.access_expires_at ?? 0) - Date.now() < REFRESH_MARGIN_MS) return { row: r, fresh: null };
  const access = await decrypt(row.access_enc, env.TOKEN_KEY);
  return { row: r, fresh: access === rejected ? null : access };
}

async function refreshHoldingLease(env: Env, userId: string, owner: string, rejected?: string): Promise<string> {
  try {
    // Someone may have refreshed between our read and winning the lease.
    const { row, fresh } = await readRow(env, userId, rejected);
    if (fresh) return fresh;

    const sentBlob = row.refresh_enc;
    const refreshToken = await decrypt(sentBlob, env.TOKEN_KEY);

    chargeFetch(env);
    let res: Response;
    try {
      res = await fetch("https://hevy.com/api/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: env.HEVY_CLIENT_ID,
          client_secret: env.HEVY_CLIENT_SECRET,
        }),
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
    } catch {
      throw new RefreshUnavailableError("request failed or timed out");
    }

    if (res.status === 400 || res.status === 401) {
      // Delete only if the refresh token we sent is still the stored one. If it changed,
      // someone else already rotated it and this rejection is just the stale token.
      const del = await db(env.DB.prepare("DELETE FROM users WHERE hevy_user_id = ? AND refresh_enc = ?").bind(userId, sentBlob).run());
      if (del.meta.changes === 1) {
        await db(deleteUser(env, userId));
        throw new RevokedError();
      }
      const current = await readFresh(env, userId, rejected);
      if (current) return current;
      throw new RefreshUnavailableError("token rotated concurrently");
    }
    if (!res.ok) throw new RefreshUnavailableError(`status ${res.status}`);

    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token || !data.refresh_token) throw new RefreshUnavailableError("malformed response");

    // New refresh token is persisted (with the access token) before the access token is returned.
    // Compare-and-set on the refresh blob we sent, so a stale writer cannot clobber newer tokens.
    const saved = await db(
      env.DB.prepare(
        `UPDATE users SET access_enc = ?, refresh_enc = ?, access_expires_at = ?
         WHERE hevy_user_id = ? AND refresh_enc = ?`,
      )
        .bind(
          await encrypt(data.access_token, env.TOKEN_KEY),
          await encrypt(data.refresh_token, env.TOKEN_KEY),
          Date.now() + (data.expires_in ?? 3600) * 1000,
          userId,
          sentBlob,
        )
        .run(),
    );
    if (saved.meta.changes !== 1) {
      const current = await readFresh(env, userId, rejected);
      if (current) return current;
      throw new RefreshUnavailableError("token rotated concurrently");
    }
    return data.access_token;
  } finally {
    // Only release our own lease; if the release fails the lease simply expires.
    await reserveEnv(env)
      .DB.prepare("UPDATE users SET refresh_lock_until = NULL, refresh_lock_owner = NULL WHERE hevy_user_id = ? AND refresh_lock_owner = ?")
      .bind(userId, owner)
      .run()
      .catch(() => undefined);
  }
}
