/**
 * Sealed state (plan 3.1, AC-15). Integrity, not secrecy.
 * seal = base64url(payload) + "." + base64url(HMAC-SHA256(secret, "signoff-ops/v1|" + payload)); payload is the JSON bytes.
 * Implement: verify with crypto.timingSafeEqual BEFORE JSON.parse; then validate with RunStateSchema (version `v`).
 */
import type { RunState } from "./types.ts";
import { notImplemented } from "./todo.ts";

export type OpenSealResult =
  | { ok: true; state: RunState }
  | { ok: false; reason: "bad_format" | "bad_signature" | "bad_json" | "bad_schema" | "old_version" | "too_large" };

export type SecretResult = { ok: true; secret: string } | { ok: false; status: 503; message: string };

/** Secret rule (AC-15): SEAL_SECRET if set; else if env.VERCEL is set -> 503; else .data/seal-secret, in-memory fallback if the write fails. */
export function getSealSecret(_env: Record<string, string | undefined>, _opts?: { dataDir?: string }): SecretResult {
  return notImplemented("getSealSecret");
}

export function sealState(_state: RunState, _secret: string): string {
  return notImplemented("sealState");
}

export function openSeal(_blob: string, _secret: string): OpenSealResult {
  return notImplemented("openSeal");
}
