// Namespace import on purpose: see the note in sessions.ts. These functions
// only ever run server-side, but the module is reachable from the client graph.
import crypto from "node:crypto";
import { promisify } from "node:util";

/**
 * Password hashing for CopyShelf accounts.
 *
 * Primary path is Bun's built-in `Bun.password` with argon2id — verified to be
 * present in this runtime (Bun 1.4.x, `Bun.password.hash(pw, { algorithm:
 * "argon2id" })` returns `$argon2id$v=19$m=65536,t=...` and `verify` round-trips).
 * `Bun.password` is looked up at call time rather than assumed at module load, so
 * the same code still works under a Node-based runtime: it then falls back to
 * scrypt from `node:crypto` with a per-password random salt.
 *
 * Stored format is self-describing, so hashes written by either path keep
 * verifying even if the runtime changes:
 *   - argon2id: `$argon2id$v=19$m=...` (Bun's own encoding)
 *   - scrypt:   `scrypt$<N>$<r>$<p>$<salt-b64>$<hash-b64>`
 *
 * Neither function ever logs or returns the plaintext.
 */

type BunPasswordApi = {
  hash: (password: string, options?: { algorithm?: string }) => Promise<string>;
  verify: (password: string, hash: string) => Promise<boolean>;
};

function bunPassword(): BunPasswordApi | null {
  const candidate = (globalThis as { Bun?: { password?: Partial<BunPasswordApi> } }).Bun?.password;
  if (
    !candidate ||
    typeof candidate.hash !== "function" ||
    typeof candidate.verify !== "function"
  ) {
    return null;
  }
  return candidate as BunPasswordApi;
}

/** Which hasher this process will use — logged at start-up diagnostics, never shown to visitors. */
export function passwordHasherName(): "argon2id" | "scrypt" {
  return bunPassword() ? "argon2id" : "scrypt";
}

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

const scrypt = promisify(crypto.scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 200;

/** Hash a plaintext password for storage. Never store the input itself. */
export async function hashPassword(password: string): Promise<string> {
  const api = bunPassword();
  if (api) return api.hash(password, { algorithm: "argon2id" });

  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    "scrypt",
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString("base64"),
    derived.toString("base64"),
  ].join("$");
}

/**
 * Check a plaintext password against a stored hash. Returns `false` for a wrong
 * password, an unknown hash format or a malformed row — never throws, so a
 * corrupt record cannot turn a sign-in attempt into a 500.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!password || !stored) return false;
  try {
    if (stored.startsWith("$argon2")) {
      const api = bunPassword();
      if (!api) return false;
      return await api.verify(password, stored);
    }
    if (stored.startsWith("scrypt$")) {
      const parts = stored.split("$");
      if (parts.length !== 6) return false;
      const [, nRaw, rRaw, pRaw, saltRaw, hashRaw] = parts;
      const N = Number(nRaw);
      const r = Number(rRaw);
      const p = Number(pRaw);
      if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
      const salt = Buffer.from(String(saltRaw), "base64");
      const expected = Buffer.from(String(hashRaw), "base64");
      if (expected.length === 0) return false;
      const derived = await scrypt(password, salt, expected.length, { N, r, p });
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    }
    return false;
  } catch {
    return false;
  }
}
