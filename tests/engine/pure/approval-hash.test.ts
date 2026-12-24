import { describe, expect, it } from "vitest";
import { approvalHash, argsHash } from "../../../src/domain/keys.ts";
import { policy } from "../../../src/host/policy-config.ts";
import { approve, canSend, createApproval, edit, markUsed } from "../../../src/engine/approvals.ts";
import { COMMENT_ARGS, MSG_ARGS, RUN_ID, TASK_ARGS } from "./fixtures.ts";

const NOW = Date.parse("2026-03-12T09:00:00Z");
const subject = (args: unknown) => ({ runId: RUN_ID, stepId: "s5", server: "board", tool: "create_task", args });

describe("approval hash binding", () => {
  it("AC-05: the approval carries sha256(canonical{run, step, server, tool, args, policyVersion})", () => {
    const a = createApproval(subject(TASK_ARGS), policy, NOW);
    expect(a.hash).toBe(approvalHash({ runId: RUN_ID, stepId: "s5", server: "board", tool: "create_task", args: TASK_ARGS, policyVersion: policy.version }));
    expect(a.argsHash).toBe(argsHash(TASK_ARGS));
    expect(a.state).toBe("pending");
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("AC-05: mutating each argument field of create_task, one at a time, changes the hash and voids the approval", () => {
    const base = createApproval(subject(TASK_ARGS), policy, NOW);
    const approved = approve(base, NOW);
    expect(approved.state).toBe("approved");
    const mutations: Array<[string, Record<string, unknown>]> = [
      ["title", { ...TASK_ARGS, title: TASK_ARGS.title + "!" }],
      ["description", { ...TASK_ARGS, description: "different" }],
      ["acceptance_criteria item", { ...TASK_ARGS, acceptance_criteria: ["changed", TASK_ARGS.acceptance_criteria[1]] }],
      ["acceptance_criteria added", { ...TASK_ARGS, acceptance_criteria: [...TASK_ARGS.acceptance_criteria, "extra"] }],
      ["owner_team", { ...TASK_ARGS, owner_team: "depot-tools" }],
      ["priority", { ...TASK_ARGS, priority: "P1" }],
      ["links", { ...TASK_ARGS, links: ["FF-2231"] }],
      ["links emptied", { ...TASK_ARGS, links: [] }],
      ["field added", { ...TASK_ARGS, extra: 1 }],
      ["field removed", Object.fromEntries(Object.entries(TASK_ARGS).filter(([k]) => k !== "links"))],
    ];
    const seen = new Set([base.hash]);
    for (const [name, args] of mutations) {
      expect(canSend(approved, argsHash(args), NOW), name).toBe(false);
      const h = createApproval(subject(args), policy, NOW).hash;
      expect(h, name).not.toBe(base.hash);
      seen.add(h);
    }
    expect(seen.size).toBe(mutations.length + 1);
  });

  it("AC-05: reordering JSON keys does not change the hash and the approval still sends", () => {
    const a = approve(createApproval(subject(TASK_ARGS), policy, NOW), NOW);
    const reordered = Object.fromEntries(Object.entries(TASK_ARGS).reverse());
    expect(Object.keys(reordered)[0]).toBe("links");
    expect(createApproval(subject(reordered), policy, NOW).hash).toBe(a.hash);
    expect(canSend(a, argsHash(reordered), NOW)).toBe(true);
  });

  it("AC-05: the hash depends on run, step, server, tool and policy version too", () => {
    const base = createApproval(subject(TASK_ARGS), policy, NOW).hash;
    expect(createApproval({ ...subject(TASK_ARGS), runId: "r-other" }, policy, NOW).hash).not.toBe(base);
    expect(createApproval({ ...subject(TASK_ARGS), stepId: "s6" }, policy, NOW).hash).not.toBe(base);
    expect(createApproval({ ...subject(TASK_ARGS), server: "notify" }, policy, NOW).hash).not.toBe(base);
    expect(createApproval({ ...subject(TASK_ARGS), tool: "send_message" }, policy, NOW).hash).not.toBe(base);
    expect(createApproval(subject(TASK_ARGS), { ...policy, version: policy.version + 1 }, NOW).hash).not.toBe(base);
  });

  it("AC-05: an edit yields a new hash, an approved state and the same slip expiry", () => {
    const pending = createApproval(subject(TASK_ARGS), policy, NOW);
    const edited = edit(pending, subject({ ...TASK_ARGS, owner_team: "route-planning" }), policy, NOW + 5000);
    expect(edited.state).toBe("approved");
    expect(edited.decision).toBe("edit");
    expect(edited.hash).not.toBe(pending.hash);
    expect(edited.argsHash).toBe(argsHash({ ...TASK_ARGS, owner_team: "route-planning" }));
    expect(edited.expiresAt).toBe(pending.expiresAt);
    expect(canSend(edited, argsHash(TASK_ARGS), NOW + 5000)).toBe(false);
    expect(canSend(edited, edited.argsHash, NOW + 5000)).toBe(true);
  });

  it("AC-05: an approval for one write cannot authorise a different step's arguments", () => {
    const comment = approve(createApproval({ runId: RUN_ID, stepId: "s7", server: "tracker", tool: "add_comment", args: COMMENT_ARGS }, policy, NOW), NOW);
    expect(canSend(comment, argsHash(MSG_ARGS), NOW)).toBe(false);
    expect(canSend(comment, argsHash(COMMENT_ARGS), NOW)).toBe(true);
  });

  it("AC-05: a pending (undecided), rejected or void approval can never send, even with matching arguments", () => {
    const pending = createApproval(subject(TASK_ARGS), policy, NOW);
    expect(canSend(pending, pending.argsHash, NOW)).toBe(false);
    expect(canSend({ ...pending, state: "rejected" }, pending.argsHash, NOW)).toBe(false);
    expect(canSend({ ...pending, state: "void" }, pending.argsHash, NOW)).toBe(false);
    expect(canSend({ ...pending, state: "expired" }, pending.argsHash, NOW)).toBe(false);
  });

  it("AC-05: the helpers do not mutate their input", () => {
    const pending = createApproval(subject(TASK_ARGS), policy, NOW);
    const frozen = Object.freeze({ ...pending });
    expect(() => approve(frozen, NOW)).not.toThrow();
    expect(() => markUsed(approve(frozen, NOW), NOW)).not.toThrow();
    expect(frozen.state).toBe("pending");
  });
});
