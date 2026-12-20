import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { decrypt, encrypt, hmacHex, verifyHevySignature } from "../../src/auth/crypto";

const OTHER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

describe("encrypt/decrypt", () => {
  it("round-trips and uses a random IV", async () => {
    const a = await encrypt("secret-token", env.TOKEN_KEY);
    const b = await encrypt("secret-token", env.TOKEN_KEY);
    expect(a).not.toBe(b);
    expect(a).not.toContain("secret-token");
    expect(await decrypt(a, env.TOKEN_KEY)).toBe("secret-token");
  });
  it("fails with a different key", async () => {
    const a = await encrypt("secret-token", env.TOKEN_KEY);
    await expect(decrypt(a, OTHER_KEY)).rejects.toThrow();
  });
  it("fails on a tampered blob", async () => {
    const a = await encrypt("secret-token", env.TOKEN_KEY);
    const bytes = Uint8Array.from(atob(a), (c) => c.charCodeAt(0));
    bytes[bytes.length - 1] ^= 1;
    await expect(decrypt(btoa(String.fromCharCode(...bytes)), env.TOKEN_KEY)).rejects.toThrow();
  });
});

describe("verifyHevySignature", () => {
  const body = '{"type":"workout.created","workoutId":"w1","userId":"u1"}';
  it("accepts a correct signature", async () => {
    const sig = "sha256=" + (await hmacHex(body, "shh"));
    expect(await verifyHevySignature(body, sig, "shh")).toBe(true);
  });
  it("rejects a wrong signature", async () => {
    const sig = "sha256=" + (await hmacHex(body, "other"));
    expect(await verifyHevySignature(body, sig, "shh")).toBe(false);
  });
  it("rejects a missing header", async () => {
    expect(await verifyHevySignature(body, null, "shh")).toBe(false);
  });
  it("rejects different lengths, wrong prefix and non-hex", async () => {
    expect(await verifyHevySignature(body, "sha256=abcd", "shh")).toBe(false);
    expect(await verifyHevySignature(body, "sha256=" + "z".repeat(64), "shh")).toBe(false);
    const hex = await hmacHex(body, "shh");
    expect(await verifyHevySignature(body, "sha1=" + hex, "shh")).toBe(false);
    expect(await verifyHevySignature(body, hex, "shh")).toBe(false);
  });
});
