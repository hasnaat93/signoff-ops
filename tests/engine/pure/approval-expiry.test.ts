import { describe, expect, it } from "vitest";
import { ManualClock } from "../../../src/domain/clock.ts";
import { argsHash } from "../../../src/domain/keys.ts";
import { policy } from "../../../src/host/policy-config.ts";
import { applyExpiry, approve, canSend, createApproval, markUsed, reject, reissue, remainingMs, voidApproval } from "../../../src/engine/approvals.ts";
import { RUN_ID, TASK_ARGS } from "./fixtures.ts";

const subject = (args: unknown = TASK_ARGS) => ({ runId: RUN_ID, stepId: "s5", server: "board", tool: "create_task", args });
const TTL_MS = policy.limits.approvalTtlSeconds * 1000;

describe("approval expiry and lifetime", () => {
  it("AC-06: the TTL is 10 minutes from the policy", () => {
    const clock = new ManualClock();
    const a = createApproval(subject(), policy, clock.now());
    expect(TTL_MS).toBe(600_000);
    expect(Date.parse(a.expiresAt) - Date.parse(a.requestedAt)).toBe(600_000);
    expect(remainingMs(a, clock.now())).toBe(600_000);
    clock.advance(90_000);
    expect(remainingMs(a, clock.now())).toBe(510_000);
  });

  it("AC-06: a pending approval expires at its expiry time, not before", () => {
    const clock = new ManualClock();
    const a = createApproval(subject(), policy, clock.now());
    clock.advance(TTL_MS - 1);
    expect(applyExpiry(a, clock.now()).state).toBe("pending");
    clock.advance(1);
    expect(applyExpiry(a, clock.now()).state).toBe("expired");
    expect(remainingMs(applyExpiry(a, clock.now()), clock.now())).toBeUndefined();
    expect(a.state).toBe("pending");
  });

  it("AC-06: an approved but unsent approval expires too, and cannot be sent or used", () => {
    const clock = new ManualClock();
    const approved = approve(createApproval(subject(), policy, clock.now()), clock.now());
    clock.advance(TTL_MS + 1);
    expect(applyExpiry(approved, clock.now()).state).toBe("expired");
    expect(canSend(approved, approved.argsHash, clock.now())).toBe(false);
    expect(() => markUsed(approved, clock.now())).toThrow(/expired/);
  });

  it("AC-06: an expired approval cannot be approved or rejected", () => {
    const clock = new ManualClock();
    const a = createApproval(subject(), policy, clock.now());
    clock.advance(TTL_MS + 5);
    expect(approve(a, clock.now()).state).toBe("expired");
    expect(reject(a, clock.now(), "late").state).toBe("expired");
  });

  it("AC-06: a USED approval never expires and is never re-checked against the clock", () => {
    const clock = new ManualClock();
    const used = markUsed(approve(createApproval(subject(), policy, clock.now()), clock.now()), clock.now());
    expect(used.state).toBe("used");
    clock.advance(24 * 3600 * 1000);
    expect(applyExpiry(used, clock.now())).toBe(used);
    expect(remainingMs(used, clock.now())).toBeUndefined();
  });

  it("AC-06: a retry of the same action (same hash) after the TTL still sends and is not a second use", () => {
    const clock = new ManualClock();
    const approved = approve(createApproval(subject(), policy, clock.now()), clock.now());
    const used = markUsed(approved, clock.now());
    clock.advance(3 * TTL_MS);
    expect(canSend(used, argsHash(TASK_ARGS), clock.now())).toBe(true);
    expect(markUsed(used, clock.now())).toBe(used);
  });

  it("AC-06: a used approval does not authorise DIFFERENT arguments", () => {
    const clock = new ManualClock();
    const used = markUsed(approve(createApproval(subject(), policy, clock.now()), clock.now()), clock.now());
    expect(canSend(used, argsHash({ ...TASK_ARGS, title: "another task" }), clock.now())).toBe(false);
  });

  it("AC-06: only an approved approval can be marked used", () => {
    const clock = new ManualClock();
    const pending = createApproval(subject(), policy, clock.now());
    expect(() => markUsed(pending, clock.now())).toThrow(/pending/);
    expect(() => markUsed({ ...pending, state: "void" }, clock.now())).toThrow(/void/);
    expect(() => markUsed({ ...pending, state: "rejected" }, clock.now())).toThrow(/rejected/);
  });

  it("AC-06: the states that cannot expire stay as they are", () => {
    const clock = new ManualClock();
    const a = createApproval(subject(), policy, clock.now());
    clock.advance(TTL_MS * 2);
    for (const state of ["used", "void", "rejected", "expired"] as const) {
      const s = { ...a, state };
      expect(applyExpiry(s, clock.now())).toBe(s);
    }
  });

  it("AC-06: an unreadable expiresAt counts as expired (fail closed)", () => {
    const a = createApproval(subject(), policy, Date.now());
    expect(applyExpiry({ ...a, expiresAt: "not a date" }, 0).state).toBe("expired");
  });

  it("AC-06: Request approval again after expiry keeps the step, gets a new expiry and records the old hash (hash itself is unchanged: see report)", () => {
    const clock = new ManualClock();
    const first = createApproval(subject(), policy, clock.now());
    clock.advance(TTL_MS + 1000);
    const expired = applyExpiry(first, clock.now());
    const again = reissue(expired, subject(), policy, clock.now());
    expect(again.state).toBe("pending");
    expect(again.stepId).toBe(first.stepId);
    expect(again.previousHash).toBe(first.hash);
    expect(Date.parse(again.expiresAt)).toBe(clock.now() + TTL_MS);
    expect(Date.parse(again.expiresAt)).toBeGreaterThan(Date.parse(first.expiresAt));
    // unchanged arguments: the hash holds no time, so it stays the same (reported to the lead)
    expect(again.hash).toBe(first.hash);
  });

  it("AC-05, AC-06: Request approval again after a tamper gets a NEW hash and keeps the voided one as previousHash", () => {
    const clock = new ManualClock();
    const approved = approve(createApproval(subject(), policy, clock.now()), clock.now());
    const tampered = { ...TASK_ARGS, owner_team: "depot-tools" };
    expect(canSend(approved, argsHash(tampered), clock.now())).toBe(false);
    const voided = voidApproval(approved);
    expect(voided.state).toBe("void");
    expect(voided.previousHash).toBe(approved.hash);
    clock.advance(1000);
    const again = reissue(voided, subject(tampered), policy, clock.now());
    expect(again.hash).not.toBe(approved.hash);
    expect(again.previousHash).toBe(approved.hash);
    expect(again.state).toBe("pending");
    expect(canSend(again, argsHash(tampered), clock.now())).toBe(false);
  });

  it("AC-05: a void approval keeps the approved hash in previousHash and shows the hash of the arguments now in hash", () => {
    const clock = new ManualClock();
    const approved = approve(createApproval(subject(), policy, clock.now()), clock.now());
    const tampered = createApproval(subject({ ...TASK_ARGS, owner_team: "depot-tools" }), policy, clock.now());
    const voided = voidApproval(approved, tampered.hash);
    expect(voided.state).toBe("void");
    expect(voided.previousHash).toBe(approved.hash);
    expect(voided.hash).toBe(tampered.hash);
    expect(voided.hash).not.toBe(approved.hash);
  });

  it("AC-06: reissue is only for void or expired approvals, and only for the same step", () => {
    const clock = new ManualClock();
    const a = createApproval(subject(), policy, clock.now());
    expect(() => reissue(a, subject(), policy, clock.now())).toThrow(/pending/);
    expect(() => reissue(markUsed(approve(a, clock.now()), clock.now()), subject(), policy, clock.now())).toThrow(/used/);
    expect(() => reissue({ ...a, state: "void" }, { ...subject(), stepId: "s9" }, policy, clock.now())).toThrow(/same step/);
  });

  it("AC-06: a used approval cannot be voided (the action was already sent)", () => {
    const clock = new ManualClock();
    const used = markUsed(approve(createApproval(subject(), policy, clock.now()), clock.now()), clock.now());
    expect(voidApproval(used)).toBe(used);
  });

  it("AC-04: reject records the reason and decision and keeps the hash", () => {
    const clock = new ManualClock();
    const a = createApproval(subject(), policy, clock.now());
    clock.advance(4000);
    const r = reject(a, clock.now(), "owner team not confirmed");
    expect(r).toMatchObject({ state: "rejected", decision: "reject", reason: "owner team not confirmed", hash: a.hash });
    expect(r.decidedAt).toBe(new Date(clock.now()).toISOString());
    expect(canSend(r, a.argsHash, clock.now())).toBe(false);
  });
});
