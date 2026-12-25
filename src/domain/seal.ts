/**
 * Sealed state (AC-15). Integrity, not secrecy: the visitor can read the blob.
 * seal = base64url(payload) + "." + base64url(HMAC-SHA256(secret, "signoff-ops/v1|" + payload)); payload is the JSON bytes.
 *
 * Order of checks in openSeal, and why:
 *  1. size and shape of the string (cheap, no crypto, no parse);
 *  2. HMAC compared with crypto.timingSafeEqual (lengths checked first);
 *  3. only then JSON.parse (so unsigned input never reaches the parser);
 *  4. version `v` (an older number means "start a new run", not a crash);
 *  5. RunStateSchema (zod) for the shape.
 * No input makes openSeal throw.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_STATE_BYTES, SEAL_HEADER_VERSION } from "./api.ts";
import type { RunState } from "./types.ts";
import { RunStateSchema, STATE_VERSION } from "./types.ts";

export type OpenSealResult =
  | { ok: true; state: RunState }
  | { ok: false; reason: "bad_format" | "bad_signature" | "bad_json" | "bad_schema" | "old_version" | "too_large" };

export type SecretResult = { ok: true; secret: string } | { ok: false; status: 503; message: string };

const SECRET_FILE_NAME = "seal-secret";
const SECRET_DIR_NAME = ".data";
/** a persisted secret shorter than this is treated as damaged and replaced */
/** A secret shorter than this counts as not set, whether it comes from the environment or from the persisted file. */
const MIN_PERSISTED_SECRET_CHARS = 32;
const SIGNATURE_BYTES = 32;
const SIGNATURE_CHARS = 43; // base64url of 32 bytes, no padding

let memorySecret: string | undefined;
const persistedSecrets = new Map<string, string>();

/** Test helper: forget cached secrets so a test can simulate a fresh process. */
export function resetSealSecretCache(): void {
  memorySecret = undefined;
  persistedSecrets.clear();
}

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

function readPersisted(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8").trim();
    return text.length >= MIN_PERSISTED_SECRET_CHARS ? text : undefined;
  } catch {
    return undefined;
  }
}

function persistSecret(dir: string): string | undefined {
  const file = join(dir, SECRET_FILE_NAME);
  const existing = readPersisted(file);
  if (existing) return existing;
  try {
    mkdirSync(dir, { recursive: true });
    // "wx" so two processes starting together cannot overwrite each other; a damaged file is replaced with "w".
    const secret = newSecret();
    try {
      writeFileSync(file, `${secret}\n`, { flag: existsSync(file) ? "w" : "wx", mode: 0o600 });
      return secret;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return readPersisted(file);
      return undefined;
    }
  } catch {
    return undefined;
  }
}

/** Secret rule (AC-15): SEAL_SECRET if it has at least 32 characters; else if env.VERCEL is set -> 503; else .data/seal-secret, in-memory fallback if the write fails. */
export function getSealSecret(env: Record<string, string | undefined>, opts?: { dataDir?: string }): SecretResult {
  const fromEnv = env.SEAL_SECRET;
  if (fromEnv !== undefined && fromEnv.length >= MIN_PERSISTED_SECRET_CHARS) return { ok: true, secret: fromEnv };
  if (env.VERCEL !== undefined && env.VERCEL !== "") {
    return {
      ok: false,
      status: 503,
      message: "SEAL_SECRET is not set on this deployment. The state seal needs a secret; it is never generated on Vercel, and it must have at least 32 characters.",
    };
  }
  const base = opts?.dataDir ?? process.cwd();
  const dir = join(base, SECRET_DIR_NAME);
  const cached = persistedSecrets.get(dir);
  if (cached) return { ok: true, secret: cached };
  const persisted = persistSecret(dir);
  if (persisted) {
    persistedSecrets.set(dir, persisted);
    return { ok: true, secret: persisted };
  }
  memorySecret ??= newSecret();
  return { ok: true, secret: memorySecret };
}

function signature(secret: string, payload: Uint8Array): Buffer {
  return createHmac("sha256", secret).update(SEAL_HEADER_VERSION).update(payload).digest();
}

export function sealState(state: RunState, secret: string): string {
  const payload = Buffer.from(JSON.stringify(state), "utf8");
  return `${payload.toString("base64url")}.${signature(secret, payload).toString("base64url")}`;
}

const B64URL_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function isBase64Url(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (!B64URL_CHARS.includes(text[i]!)) return false;
  return true;
}

export function openSeal(blob: string, secret: string): OpenSealResult {
  if (typeof blob !== "string") return { ok: false, reason: "bad_format" };
  // 1. size and shape. Length arithmetic only; nothing is decoded yet.
  const maxBlobChars = Math.ceil((MAX_STATE_BYTES * 4) / 3) + 1 + SIGNATURE_CHARS;
  if (blob.length > maxBlobChars) return { ok: false, reason: "too_large" };
  const dot = blob.indexOf(".");
  if (dot <= 0 || dot !== blob.lastIndexOf(".")) return { ok: false, reason: "bad_format" };
  const payloadPart = blob.slice(0, dot);
  const sigPart = blob.slice(dot + 1);
  if (payloadPart.length % 4 === 1 || !isBase64Url(payloadPart) || !isBase64Url(sigPart)) {
    return { ok: false, reason: "bad_format" };
  }
  const payload = Buffer.from(payloadPart, "base64url");
  if (payload.length > MAX_STATE_BYTES) return { ok: false, reason: "too_large" };

  // 2. signature, constant time, before any parse.
  const given = Buffer.from(sigPart, "base64url");
  const expected = signature(secret, payload);
  if (given.length !== SIGNATURE_BYTES || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "bad_signature" };
  }

  // 3. parse (the payload is now known to be ours).
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString("utf8"));
  } catch {
    return { ok: false, reason: "bad_json" };
  }

  // 4. version.
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const v = (parsed as { v?: unknown }).v;
    if (typeof v === "number" && v < STATE_VERSION) return { ok: false, reason: "old_version" };
  }

  // 5. shape.
  const checked = RunStateSchema.safeParse(parsed);
  if (!checked.success) return { ok: false, reason: "bad_schema" };
  return { ok: true, state: checked.data };
}
