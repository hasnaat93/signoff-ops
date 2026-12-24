/** Hash-chained journal (AC-14). entry.hash = sha256(canonical{i, at, type, stepId, data, prev}); first prev = GENESIS_HASH; data is redacted before hashing. */
import type { Clock } from "../domain/clock.ts";
import type { JournalEntry, JournalType } from "../domain/types.ts";
import type { VerifyResponse } from "../domain/api.ts";
import { notImplemented } from "../domain/todo.ts";

export function makeEntry(_journal: readonly JournalEntry[], _clock: Clock, _input: { type: JournalType; stepId?: string; data: unknown }): JournalEntry {
  return notImplemented("makeEntry");
}

/** Runs on JSON a visitor can edit: accepts unknown input and reports the first broken index. Detects partial edits only (AC-14). */
export function verifyJournal(_entries: unknown): VerifyResponse {
  return notImplemented("verifyJournal");
}
