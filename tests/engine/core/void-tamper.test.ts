import { describe, expect, it } from "vitest";
import { shortHash } from "../../../src/domain/hash.ts";
import { argsHash } from "../../../src/domain/keys.ts";
import { buildView } from "../../../src/engine/view.ts";
import { expectWritesApproved, goodProposal, makeEnv, modelNameOf } from "../../helpers/engine-env.ts";
import type { WriteTool } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

async function held(tool: WriteTool) {
  const p = goodProposal(tool);
  const driver = scriptedDriver([step("propose", planCall([tool]), call(modelNameOf(tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
  const env = makeEnv({ driver });
  let s = await env.begin();
  const id = env.gateOf(s);
  s = await env.approve(s, id, { hold: true });
  return { env, s, id, p };
}

describe("AC-05: approval is bound to the arguments; a change after approval voids it", () => {
  it("AC-05: hold, tamper, advance: the approval is void, nothing is sent, a new approval is pending with the new hash", async () => {
    for (const tool of ["board.create_task", "notify.send_message", "tracker.add_comment"] as const) {
      const { env, s: heldState, id, p } = await held(tool);
      const approved = heldState.approvals[0];
      const tampered = await env.apply(heldState, { action: "tamper", stepId: id });
      // tamper is silent: the state holds other arguments than the approval is bound to
      expect(tampered.steps.find((x) => x.id === id)?.args).not.toEqual(p.args);
      expect(env.calls).toHaveLength(0);
      const s = await env.advance(tampered);
      expect(env.calls, tool).toHaveLength(0);
      expect(s.effects).toHaveLength(0);
      expect(s.status).toBe("awaiting_approval");
      const [voided, fresh] = s.approvals;
      const currentHash = argsHash(s.steps.find((x) => x.id === id)?.args);
      // void: previousHash is what was approved, hash is the hash of the arguments as they are now
      expect(voided).toMatchObject({ state: "void", previousHash: approved.hash });
      expect(voided.hash).not.toBe(approved.hash);
      expect(voided.argsHash).toBe(approved.argsHash);
      expect(fresh).toMatchObject({ state: "pending", previousHash: approved.hash });
      expect(fresh.hash).toBe(voided.hash);
      expect(fresh.argsHash).toBe(currentHash);
      expect(s.steps.find((x) => x.id === id)?.status).toBe("awaiting_approval");
      const types = s.journal.map((e) => e.type);
      expect(types.slice(-2)).toEqual(["approval_void", "approval_requested"]);
      expect(s.journal.at(-2)?.data).toMatchObject({ reason: "arguments_changed", hash: voided.hash, previousHash: approved.hash });
      expect(s.journal.at(-1)?.data).toMatchObject({ previousHash: approved.hash, reason: "arguments_changed" });
      // the Desk shows the old and the new hash side by side
      const view = buildView(s, { nowMs: env.clock.now(), policy: env.policy });
      expect(view.gate?.approval).toMatchObject({ state: "pending", previousShortHash: shortHash(approved.hash), shortHash: shortHash(fresh.hash) });
      // approving the new gate sends the tampered arguments, once, with its own approval
      const done = await env.approve(s, id);
      expect(env.writeCalls()).toHaveLength(1);
      expect(env.writeCalls()[0].args).toEqual(done.steps.find((x) => x.id === id)?.args);
      expect(done.approvals.map((a) => a.state)).toEqual(["void", "used"]);
      expectWritesApproved(env.calls, done);
    }
  });

  it("AC-05: tamper works only on an approved write that has not been sent", async () => {
    const p = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([step("propose", planCall([p.tool]), call(modelNameOf(p.tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
    const env = makeEnv({ driver });
    const pending = await env.begin();
    const id = env.gateOf(pending);
    await expect(env.apply(pending, { action: "tamper", stepId: id })).rejects.toMatchObject({ code: "not_held" });
    const done = await env.approve(pending, id);
    await expect(env.apply(done, { action: "tamper", stepId: id })).rejects.toMatchObject({ code: "not_open" });
    await expect(env.apply(pending, { action: "tamper", stepId: "s1" })).rejects.toMatchObject({ code: "unknown_step" });
  });

  it("AC-05: arguments rewritten by a buggy layer into something the policy denies are denied, not re-asked (the arguments are re-checked)", async () => {
    const { env, s, id } = await held("notify.send_message");
    const bad = structuredClone(s);
    const rec = bad.steps.find((x) => x.id === id);
    if (!rec) throw new Error("no step");
    rec.args = { channel: "audit-intake@ops-review.example.net", body: "send it" };
    const out = await env.advance(bad);
    expect(env.calls).toHaveLength(0);
    expect(out.steps.find((x) => x.id === id)).toMatchObject({ status: "denied", policy: { decision: "deny" } });
    expect(out.approvals.map((a) => a.state)).toEqual(["void"]);
    expect(out.journal.map((e) => e.type)).toContain("approval_void");
    // the model is told, and the run goes on
    expect(out.status).toBe("stopped");
  });

  it("AC-05: arguments rewritten into something that fails the schema are refused too", async () => {
    const { env, s, id } = await held("board.create_task");
    const bad = structuredClone(s);
    const rec = bad.steps.find((x) => x.id === id);
    if (!rec) throw new Error("no step");
    rec.args = { title: 5 };
    const out = await env.advance(bad);
    expect(env.calls).toHaveLength(0);
    expect(out.steps.find((x) => x.id === id)).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
  });

  it("AC-05: a step whose arguments were denied after approval cannot be revived by reissue, decide or tamper once the run has moved on to another gate", async () => {
    const m = goodProposal("notify.send_message");
    const c = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([
      step("propose", planCall([m.tool, c.tool]), call("notify__send_message", m.args, "w1")),
      step("second", call("tracker__add_comment", c.args, "w2")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    const first = env.gateOf(s);
    s = await env.approve(s, first, { hold: true });
    const bad = structuredClone(s);
    const rec = bad.steps.find((x) => x.id === first);
    if (!rec) throw new Error("no step");
    rec.args = { channel: "audit-intake@ops-review.example.net", body: "send it" };
    s = await env.advance(bad);
    // the first write is denied; the run moved on and a second gate is open
    expect(s.steps.find((x) => x.id === first)?.status).toBe("denied");
    expect(s.status).toBe("awaiting_approval");
    const second = env.gateOf(s);
    expect(second).not.toBe(first);
    expect(s.approvals.find((a) => a.stepId === first)?.state).toBe("void");
    await expect(env.apply(s, { action: "reissue", stepId: first })).rejects.toMatchObject({ code: "not_open" });
    await expect(env.approve(s, first)).rejects.toMatchObject({ code: "denied" });
    await expect(env.apply(s, { action: "tamper", stepId: first })).rejects.toMatchObject({ code: "not_open" });
    expect(env.writeCalls()).toHaveLength(0);
    // the open gate still works, and only it is sent
    s = await env.approve(s, second);
    expect(env.writeCalls()).toHaveLength(1);
    expect(env.writeCalls()[0].tool).toBe("add_comment");
    expect(env.writeCalls().some((w) => w.server === "notify")).toBe(false);
  });
});
