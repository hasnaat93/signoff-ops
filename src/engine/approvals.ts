/** Approval lifetime rules (AC-05, AC-06). approvalHash() is in domain/keys.ts. */
import type { Approval } from "../domain/types.ts";
import { notImplemented } from "../domain/todo.ts";

/** Expiry applies only to `pending` and `approved` (unsent). `used` is never re-checked against the clock. Returns the approval, possibly now `expired`. */
export function applyExpiry(_approval: Approval, _nowMs: number): Approval {
  return notImplemented("applyExpiry");
}
