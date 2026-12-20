import { env } from "cloudflare:test";
import { encrypt } from "../src/auth/crypto";

export type FetchCall = { url: string; method: string; headers: Headers; body: string };
type Handler = (call: FetchCall) => Response | Promise<Response>;

/** Replaces globalThis.fetch with a recorder that answers via `handler`. Returns calls + restore. */
export function stubFetch(handler: Handler) {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const call = { url: req.url, method: req.method, headers: req.headers, body: await req.text() };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = original) };
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function seedUser(opts: {
  id?: string;
  access?: string;
  refresh?: string;
  expiresAt?: number;
  lockUntil?: number | null;
}) {
  const id = opts.id ?? "u1";
  await env.DB.prepare("DELETE FROM users WHERE hevy_user_id = ?").bind(id).run();
  await env.DB.prepare(
    `INSERT INTO users (hevy_user_id, username, weight_unit, access_enc, refresh_enc, access_expires_at, refresh_lock_until, created_at)
     VALUES (?, 'tester', 'kg', ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      await encrypt(opts.access ?? "access-old", env.TOKEN_KEY),
      await encrypt(opts.refresh ?? "refresh-old", env.TOKEN_KEY),
      opts.expiresAt ?? Date.now() - 1000,
      opts.lockUntil ?? null,
      Date.now(),
    )
    .run();
  return id;
}
