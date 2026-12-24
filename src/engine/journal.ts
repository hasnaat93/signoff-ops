/**
 * Hash-chained journal (AC-14).
 *
 * entry.hash = sha256(canonical{i, at, type, stepId, data, prev}); the first entry has prev = GENESIS_HASH;
 * `data` is redacted before hashing, so what the chain covers is what the visitor can see.
 *
 * Honest scope. The chain detects: an edited field, a deleted entry in the middle, a reorder, and removal of the
 * first entries. It does NOT detect: removal of the TAIL (a shorter chain is a valid chain), or a rewrite of the
 * whole chain from some point on (anyone who can recompute hashes can forge it, including a rewrite of only the
 * last entry). Hosted mode relies on the seal for protection; a real audit log needs an external append-only store.
 */
import { GENESIS_HASH, hashOf } from "../domain/hash.ts";
import { isoAt } from "../domain/clock.ts";
import type { Clock } from "../domain/clock.ts";
import { redactDeep } from "../domain/redact.ts";
import type { JournalEntry, JournalType } from "../domain/types.ts";
import type { VerifyResponse } from "../domain/api.ts";

/** The exact object that is hashed for an entry. */
function hashInput(e: { i: number; at: string; type: string; stepId?: string; data: unknown; prev: string }): unknown {
  return { i: e.i, at: e.at, type: e.type, stepId: e.stepId, data: e.data, prev: e.prev };
}

/**
 * Creates the next journal entry (it does not append it; the caller does).
 *
 * @param journal entries so far; the new entry gets `i = journal.length` and links to the last one's hash
 *   (GENESIS_HASH when the journal is empty).
 * @param clock injected clock; `at` is its ISO time.
 * @param input type, optional step id and `data`. `data` is redacted (secret-shaped strings become `[redacted]`)
 *   and normalised through JSON (undefined becomes null, undefined members vanish) BEFORE hashing, so the hash
 *   still matches after the state is sealed, sent to the browser and parsed again.
 * @returns the entry with its hash. `stepId` is left out of the object when not given.
 */
export function makeEntry(
  journal: readonly JournalEntry[],
  clock: Clock,
  input: { type: JournalType; stepId?: string; data: unknown },
): JournalEntry {
  const redacted = redactDeep(input.data === undefined ? null : input.data);
  const text = JSON.stringify(redacted);
  const data: unknown = text === undefined ? null : JSON.parse(text);
  const last = journal.length > 0 ? journal[journal.length - 1] : undefined;
  const base = {
    i: journal.length,
    at: isoAt(clock),
    type: input.type,
    ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
    data,
    prev: last === undefined ? GENESIS_HASH : last.hash,
  };
  return { ...base, hash: hashOf(hashInput(base)) };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Checks a journal the visitor may have edited. Accepts ANY JSON (not a list, rows that are not objects, missing
 * fields, wrong types) and never throws.
 *
 * Per entry, in this order: shape, index equals position, `prev` equals the previous entry's hash (GENESIS_HASH
 * for the first), stored hash equals the recomputed hash. The first failure is reported.
 *
 * @returns `{ok: true}` when the chain is intact (an empty list is intact), else `{ok: false, firstBadIndex, reason}`
 *   where `firstBadIndex` is the position of the first bad row and `reason` is one short sentence. A value that is
 *   not a list has no index and carries only a reason.
 *
 * Not detected (stated in the tests): a removed tail, and any rewrite that recomputes the hashes from some point on.
 */
export function verifyJournal(entries: unknown): VerifyResponse {
  if (!Array.isArray(entries)) return { ok: false, reason: "The journal must be a JSON list of entries." };
  let prev = GENESIS_HASH;
  for (let pos = 0; pos < entries.length; pos++) {
    const e: unknown = entries[pos];
    const bad = (reason: string): VerifyResponse => ({ ok: false, firstBadIndex: pos, reason: `Entry ${pos}: ${reason}` });
    if (!isPlainObject(e)) return bad("not an object.");
    if (typeof e.i !== "number" || !Number.isInteger(e.i)) return bad("field i is missing or not an integer.");
    for (const f of ["at", "type", "prev", "hash"] as const) {
      if (typeof e[f] !== "string") return bad(`field ${f} is missing or not text.`);
    }
    if (e.stepId !== undefined && typeof e.stepId !== "string") return bad("field stepId is not text.");
    if (!("data" in e)) return bad("field data is missing.");
    if (e.i !== pos) return bad(`index says ${e.i} but the entry is at position ${pos} (entry removed or moved).`);
    if (e.prev !== prev) return bad(pos === 0 ? "prev is not the start marker (entries removed from the start)." : `prev does not match the hash of entry ${pos - 1} (entry removed, moved or edited).`);
    let recomputed: string;
    try {
      recomputed = hashOf(hashInput({ i: e.i, at: e.at as string, type: e.type as string, stepId: e.stepId as string | undefined, data: e.data, prev: e.prev as string }));
    } catch {
      return bad("content cannot be hashed.");
    }
    if (recomputed !== e.hash) return bad("content does not match its hash (entry edited).");
    prev = e.hash as string;
  }
  return { ok: true };
}
