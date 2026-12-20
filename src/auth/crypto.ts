// Web Crypto only. Nothing here logs or returns key material.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(byteLength = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison; length difference is the only early exit. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function aesKey(keyB64: string): Promise<CryptoKey> {
  const raw = fromBase64(keyB64);
  if (raw.length !== 32) throw new Error("TOKEN_KEY must be 32 bytes (base64)");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** AES-GCM; blob = base64(iv(12) || ciphertext+tag). */
export async function encrypt(plain: string, keyB64: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(keyB64), enc.encode(plain)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return toBase64(out);
}

export async function decrypt(blob: string, keyB64: string): Promise<string> {
  const bytes = fromBase64(blob);
  if (bytes.length < 13) throw new Error("ciphertext too short");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, 12) },
    await aesKey(keyB64),
    bytes.slice(12),
  );
  return dec.decode(pt);
}

async function hmacBytes(message: string, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

export async function hmacHex(message: string, secret: string): Promise<string> {
  return toHex(await hmacBytes(message, secret));
}

/** Header format: `sha256=<hex HMAC-SHA256 of the raw body, key = client secret>`. */
export async function verifyHevySignature(rawBody: string, header: string | null, secret: string): Promise<boolean> {
  if (!header || !header.startsWith("sha256=")) return false;
  const given = header.slice("sha256=".length);
  if (!/^[0-9a-fA-F]{64}$/.test(given)) return false;
  const expected = await hmacBytes(rawBody, secret);
  const givenBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) givenBytes[i] = parseInt(given.slice(i * 2, i * 2 + 2), 16);
  return constantTimeEqual(expected, givenBytes);
}

/** `value.hexHmac` — for the OAuth state cookie. */
export async function signValue(value: string, secret: string): Promise<string> {
  return `${value}.${await hmacHex(value, secret)}`;
}

/** Returns the value if the signature is valid, else null. */
export async function verifySigned(signed: string | undefined, secret: string): Promise<string | null> {
  if (!signed) return null;
  const dot = signed.lastIndexOf(".");
  if (dot < 1) return null;
  const value = signed.slice(0, dot);
  const sig = signed.slice(dot + 1);
  if (!/^[0-9a-f]{64}$/.test(sig)) return null;
  const expected = await hmacHex(value, secret);
  return constantTimeEqual(enc.encode(expected), enc.encode(sig)) ? value : null;
}
