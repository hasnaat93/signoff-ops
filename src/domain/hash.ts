import { createHash } from "node:crypto";
import { canonical } from "./canonical.ts";

/** First `prev` of every journal chain. */
export const GENESIS_HASH = "0".repeat(64);

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** sha256 of the canonical JSON of a value. */
export function hashOf(value: unknown): string {
  return sha256Hex(canonical(value));
}

/** The 8 hex characters shown in stamps and journal rows. */
export function shortHash(hash: string, length = 8): string {
  return hash.slice(0, length);
}
