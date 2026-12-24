/**
 * Approval lifetime and binding rules (AC-05, AC-06). Everything here is pure: each helper returns a NEW Approval
 * and never reads a clock; the caller passes `nowMs` from the injected clock.
 *
 * States: pending -> approved -> used; pending|approved -> void (arguments changed) | expired (TTL);
 * pending -> rejected. `used` never expires and is never re-checked against the clock.
 * The hash comes from `approvalHash()` in src/domain/keys.ts; `args` never include the injected idempotency key.
 *
 * Engine usage (suggested): keep void and expired approvals in `state.approvals` as history and APPEND the result
 * of `reissue` or `createApproval`; the latest approval of a step is the live one.
 */
import { approvalHash, argsHash } from "../domain/keys.ts";
import type { Approval } from "../domain/types.ts";
import type { Policy } from "../host/policy-config.ts";

/** What identifies the write being approved. */
export interface ApprovalSubject {
  runId: string;
  stepId: string;
  server: string;
  tool: string;
  /** the arguments as they will be sent, without the idempotency key */
  args: unknown;
}

function expiresAtMs(a: Approval): number {
  const t = Date.parse(a.expiresAt);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/**
 * Applies the TTL rule (AC-06).
 * @param approval any approval
 * @param nowMs injected time, ms since epoch
 * @returns the same object when nothing changes, else a copy with state `expired`. Only `pending` and `approved`
 *   (unsent) can expire, at or after `expiresAt`; an unreadable `expiresAt` counts as expired. `used`, `void`,
 *   `rejected` and `expired` are returned unchanged: a used approval is never re-checked against the clock.
 */
export function applyExpiry(approval: Approval, nowMs: number): Approval {
  if (approval.state !== "pending" && approval.state !== "approved") return approval;
  if (nowMs >= expiresAtMs(approval)) return { ...approval, state: "expired" };
  return approval;
}

/**
 * Milliseconds left before a `pending` or `approved` approval expires (never negative), or undefined for any other
 * state. Drives the slip countdown.
 */
export function remainingMs(approval: Approval, nowMs: number): number | undefined {
  if (approval.state !== "pending" && approval.state !== "approved") return undefined;
  return Math.max(0, expiresAtMs(approval) - nowMs);
}

/**
 * Creates a `pending` approval for a write.
 * @param subject run, step, server, tool and the exact arguments about to be sent
 * @param policy supplies `version` (part of the hash) and `limits.approvalTtlSeconds`
 * @param nowMs injected time
 * @returns `{stepId, hash = approvalHash(...), argsHash, requestedAt = now, expiresAt = now + TTL, state: "pending"}`
 */
export function createApproval(subject: ApprovalSubject, policy: Policy, nowMs: number): Approval {
  return {
    stepId: subject.stepId,
    hash: approvalHash({ ...subject, policyVersion: policy.version }),
    argsHash: argsHash(subject.args),
    requestedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + policy.limits.approvalTtlSeconds * 1000).toISOString(),
    state: "pending",
  };
}

/**
 * The approver approves. Only a `pending` approval that has not expired can be approved.
 * @returns state `approved`, decision `approve`, `decidedAt`. If the approval is not pending after the expiry
 *   rule (expired, void, rejected, already approved or used) it is returned unchanged except that an overdue
 *   one is marked `expired`; callers must check `result.state === "approved"`.
 */
export function approve(approval: Approval, nowMs: number): Approval {
  const a = applyExpiry(approval, nowMs);
  if (a.state !== "pending") return a;
  return { ...a, state: "approved", decision: "approve", decidedAt: new Date(nowMs).toISOString() };
}

/**
 * The approver edits the arguments at the gate (this is also an approval of the edited arguments).
 * @param approval the pending approval
 * @param subject the SAME run, step, server and tool with the new arguments (the caller has re-validated them and
 *   re-run policy)
 * @param policy supplies the policy version
 * @returns state `approved`, decision `edit`, NEW `hash` and `argsHash`; `expiresAt` is unchanged (same slip).
 *   Unchanged (or marked expired) when the approval is not pending.
 */
export function edit(approval: Approval, subject: ApprovalSubject, policy: Policy, nowMs: number): Approval {
  const a = applyExpiry(approval, nowMs);
  if (a.state !== "pending") return a;
  return {
    ...a,
    hash: approvalHash({ ...subject, policyVersion: policy.version }),
    argsHash: argsHash(subject.args),
    state: "approved",
    decision: "edit",
    decidedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * The approver rejects. Only a `pending` approval that has not expired can be rejected.
 * @returns state `rejected`, decision `reject`, `decidedAt` and the reason when given; otherwise as `approve`.
 */
export function reject(approval: Approval, nowMs: number, reason?: string): Approval {
  const a = applyExpiry(approval, nowMs);
  if (a.state !== "pending") return a;
  return { ...a, state: "rejected", decision: "reject", decidedAt: new Date(nowMs).toISOString(), ...(reason === undefined ? {} : { reason }) };
}

/**
 * Marks the approval `used` when `intent_logged` is first written (AC-06).
 * @returns state `used`. An approval that is already `used` is returned unchanged (a retry of the same action is
 *   not a second use and is never re-checked against the clock).
 * @throws when the approval is not `approved`, or is `approved` but overdue: the engine must never log intent for
 *   an action nobody approved.
 */
export function markUsed(approval: Approval, nowMs: number): Approval {
  if (approval.state === "used") return approval;
  if (approval.state !== "approved") throw new Error(`cannot use an approval in state ${approval.state}`);
  if (applyExpiry(approval, nowMs).state === "expired") throw new Error("cannot use an expired approval");
  return { ...approval, state: "used" };
}

/**
 * Voids an approval whose arguments no longer match (the tamper rule, AC-05).
 * Pinned meaning of the two hashes on a void approval (the Desk stamp relies on it): `previousHash` is the hash that
 * was approved and is now void; `hash` is the hash of the arguments as they are now (the ones that did not match).
 * @param currentHash approval hash of the arguments about to be sent. When omitted, `hash` is left as approved.
 * @returns state `void`. The caller then creates a new approval with `reissue`. Only `pending` and `approved` can be
 *   voided; any other state is returned unchanged (a `used` approval cannot be voided: the action was already sent).
 */
export function voidApproval(approval: Approval, currentHash?: string): Approval {
  if (approval.state !== "pending" && approval.state !== "approved") return approval;
  return { ...approval, state: "void", previousHash: approval.hash, ...(currentHash === undefined ? {} : { hash: currentHash }) };
}

/**
 * "Request approval again" (AC-06): a fresh `pending` approval for the same step (the idempotency key does not
 * change because it derives from run, step and tool).
 * @param approval a `void` or `expired` approval
 * @param subject the arguments that will be sent now (after a tamper these differ from the voided approval's)
 * @returns new `pending` approval, `requestedAt = now`, `expiresAt = now + TTL`, hash from `subject`, and
 *   `previousHash` = the hash of `approval`. When the arguments are unchanged (plain expiry) the new hash equals
 *   the old one, because the hash does not contain a time.
 * @throws when the approval is in any other state.
 */
export function reissue(approval: Approval, subject: ApprovalSubject, policy: Policy, nowMs: number): Approval {
  if (approval.state !== "void" && approval.state !== "expired") throw new Error(`cannot reissue an approval in state ${approval.state}`);
  if (subject.stepId !== approval.stepId) throw new Error("reissue must keep the same step");
  return { ...createApproval(subject, policy, nowMs), previousHash: approval.hash };
}

/**
 * The tamper rule, evaluated just before send (plan 3.2 step 4).
 * @param approval the step's latest approval
 * @param currentArgsHash `argsHash()` of the arguments about to be sent
 * @param nowMs injected time
 * @returns true only when the approval is `approved` and not overdue, or is `used` (a retry of the same action,
 *   never re-checked against the clock), AND `currentArgsHash` equals the approved `argsHash`. False for every
 *   other state and whenever the arguments differ.
 */
export function canSend(approval: Approval, currentArgsHash: string, nowMs: number): boolean {
  if (approval.argsHash !== currentArgsHash) return false;
  if (approval.state === "used") return true;
  return applyExpiry(approval, nowMs).state === "approved";
}
