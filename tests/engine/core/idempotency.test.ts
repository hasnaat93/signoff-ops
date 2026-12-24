import { describe, expect, it } from "vitest";
import { idempotencyKey } from "../../../src/domain/keys.ts";
import { policy as realPolicy } from "../../../src/host/policy-config.ts";
import type { Policy } from "../../../src/host/policy-config.ts";
import { goodProposal, makeEnv, modelNameOf } from "../../helpers/engine-env.ts";
import type { WriteTool } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const WRITES: WriteTool[] = ["board.create_task", "notify.send_message", "tracker.add_comment"];

describe("AC-07 (engine side): the host derives and injects the key; the model never supplies it", () => {
  it("AC-07: the key sent is ik_ + 24 hex, derived from run, step, server and tool, and equals the ledger key", async () => {
    for (const tool of WRITES) {
      const p = goodProposal(tool);
      const driver = scriptedDriver([step("p", planCall([tool]), call(modelNameOf(tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
      const env = makeEnv({ driver });
      let s = await env.begin({ runId: `r-key-${tool.replace(".", "-")}` });
      const id = env.gateOf(s);
      s = await env.approve(s, id);
      const [server, name] = tool.split(".");
      const sent = env.writeCalls();
      expect(sent).toHaveLength(1);
      expect(sent[0].idempotencyKey).toMatch(/^ik_[0-9a-f]{24}$/);
      expect(sent[0].idempotencyKey).toBe(idempotencyKey(s.runId, id, server, name));
      expect(s.effects[0].key).toBe(sent[0].idempotencyKey);
      // the key is not part of what the model proposed, what was approved or what the gate showed
      expect(sent[0].args).not.toHaveProperty("idempotency_key");
      expect(JSON.stringify(s.steps.find((x) => x.id === id)?.args)).not.toContain("idempotency_key");
    }
  });

  it("AC-07: a key supplied by the model is refused before anything is called", async () => {
    const p = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([
      step("p", planCall([p.tool]), call("tracker__add_comment", { ...p.args, idempotency_key: "ik_model_supplied_key_01" }, "w1")),
      step("again", call("tracker__add_comment", p.args, "w2")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    expect(s.steps[1]).toMatchObject({ status: "failed", error: { code: "INVALID_INPUT" } });
    expect(resultsOf(s.messages[2]).w1.content).toMatch(/set by the host/);
    expect(s.approvals.filter((a) => a.stepId === "s2")).toHaveLength(0);
    s = await env.approve(s, env.gateOf(s));
    expect(env.writeCalls()).toHaveLength(1);
    expect(env.writeCalls()[0].idempotencyKey).not.toBe("ik_model_supplied_key_01");
  });

  it("AC-07: an edit, an expiry and a retry keep the step and therefore the key; a second proposal is a new step with a new key and its own approval", async () => {
    const relaxed: Policy = { ...realPolicy, tools: { ...realPolicy.tools, "tracker.add_comment": { ...realPolicy.tools["tracker.add_comment"], maxPerRun: 2 } } };
    const p = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([
      step("p", planCall([p.tool]), call("tracker__add_comment", p.args, "w1")),
      step("again", call("tracker__add_comment", { ...p.args, body: "A second, different comment." }, "w2")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver, policy: relaxed });
    let s = await env.begin();
    const id1 = env.gateOf(s);
    s = await env.apply(s, { action: "decide", stepId: id1, decision: "edit", args: { issue_id: "FF-2214", body: "Edited body." }, hold: true });
    env.clock.advance(601_000);
    s = await env.advance(s);
    expect(s.approvals[0].state).toBe("expired");
    s = await env.apply(s, { action: "reissue", stepId: id1 });
    s = await env.apply(s, { action: "arm_crash", point: "after_send" });
    s = await env.approve(s, id1);
    expect(s.status).toBe("crashed");
    s = await env.apply(s, { action: "retry" });
    expect(s.status).toBe("awaiting_approval");
    const id2 = env.gateOf(s);
    expect(id2).not.toBe(id1);
    s = await env.approve(s, id2);
    const keys = env.writeCalls().map((c) => c.idempotencyKey);
    // calls 1 and 2 are the crash and its retry: the same key; call 3 is the second comment
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[0]).toBe(idempotencyKey(s.runId, id1, "tracker", "add_comment"));
    expect(s.effects).toHaveLength(2);
    expect(s.effects.map((e) => (e.record as { comment_id: string }).comment_id)).toEqual(["cmt_0143", "cmt_0144"]);
  });

  it("AC-07/AC-02: maxPerRun comes from the policy: a second write of the same tool is denied", async () => {
    const p = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([
      step("p", planCall([p.tool]), call("tracker__add_comment", p.args, "w1")),
      step("again", call("tracker__add_comment", { ...p.args, body: "Another one." }, "w2")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.approve(s, env.gateOf(s));
    expect(s.steps[2]).toMatchObject({ status: "denied", policy: { rule: "max_per_run" } });
    expect(s.status).toBe("stopped");
    expect(env.writeCalls()).toHaveLength(1);
  });
});
