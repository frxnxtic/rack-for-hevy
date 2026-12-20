import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("GET /healthz returns ok", async () => {
  const res = await SELF.fetch("https://example.com/healthz");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
});

it("applies migrations: users table exists", async () => {
  const row = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='users'",
  ).first<{ name: string }>();
  expect(row?.name).toBe("users");
});
