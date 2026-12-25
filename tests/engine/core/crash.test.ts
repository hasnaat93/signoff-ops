import { describe, expect, it } from "vitest";
import { buildView, CRASHED_AFTER_SEND_TEXT, CRASHED_BEFORE_SEND_TEXT } from "../../../src/engine/view.ts";
import { expectWritesApproved, goodProposal, makeEnv, modelNameOf, WRITE_TOOL_IDS } from "../../helpers/engine-env.ts";
import type { WriteTool } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const IDS: Record<WriteTool, string> = { "board.create_task": "BRD-0945", "notify.send_message": "msg_0031", "tracker.add_comment": "cmt_0143" };

function setup(tool: WriteTool) {
  const p = goodProposal(tool);
  const driver = scriptedDriver([
    step("p", planCall([tool]), call("tracker__get_issue", { id: "FF-2214" }, "r1"), call(modelNameOf(tool), p.args, "w1")),
    step("end", (() => finishCall({ summary: "Done.", evidence: ["FF-2214"], actions: [{ tool, result_id: IDS[tool] }] }))()),
  ]);
  return makeEnv({ driver });
}

describe("AC-08: an injected crash at either point, then retry: exactly one effect", () => {
  for (const tool of WRITE_TOOL_IDS) {
    it(`AC-08: ${tool}, crash before send (point A): intent is logged, the service has nothing, retry performs the write once`, async () => {
      const env = setup(tool);
      let s = await env.begin();
      const id = env.gateOf(s);
      s = await env.apply(s, { action: "arm_crash", point: "before_send" });
      expect(s.armedCrash).toBe("before_send");
      s = await env.approve(s, id);
      expect(s.status).toBe("crashed");
      expect(s.crashedStepId).toBe(id);
      expect(s.armedCrash).toBeUndefined();
      expect(s.steps.find((x) => x.id === id)?.status).toBe("crashed");
      expect(env.writeCalls()).toHaveLength(0);
      expect(s.steps.find((x) => x.id === id)?.attempts).toBe(0);
      expect(s.effects).toHaveLength(0);
      const types = s.journal.map((e) => e.type);
      expect(types.slice(-2)).toEqual(["intent_logged", "crash_injected"]);
      expect(s.journal.at(-1)?.data).toMatchObject({ point: "before_send" });
      expect(types).not.toContain("effect_recorded");
      expect(buildView(s, { nowMs: env.clock.now(), policy: env.policy }).banners.find((b) => b.kind === "crashed")?.text).toBe(CRASHED_BEFORE_SEND_TEXT);

      s = await env.apply(s, { action: "retry" });
      expect(env.writeCalls()).toHaveLength(1);
      expect(s.effects).toHaveLength(1);
      expect(s.journal.find((e) => e.type === "reconcile")?.data).toMatchObject({ found: false });
      expect(s.journal.find((e) => e.type === "effect_recorded")?.data).toMatchObject({ tool, resultId: IDS[tool] });
      expect(s.steps.find((x) => x.id === id)?.deduplicated).toBeUndefined();
      expect(s.status).toBe("done");
      expect(s.crashedStepId).toBeUndefined();
      expectWritesApproved(env.calls, s);
    });

    it(`AC-08: ${tool}, crash after send (point B): the service has the effect, the journal does not, retry reconciles to the same record (deduplicated)`, async () => {
      const env = setup(tool);
      let s = await env.begin();
      const id = env.gateOf(s);
      s = await env.apply(s, { action: "arm_crash", point: "after_send" });
      s = await env.approve(s, id);
      expect(s.status).toBe("crashed");
      expect(env.writeCalls()).toHaveLength(1);
      // the service was called once before the crash, and the row says so
      expect(s.steps.find((x) => x.id === id)?.attempts).toBe(1);
      // the two parts of the document disagree, exactly as docs/design.md describes
      expect(s.effects).toHaveLength(1);
      expect(s.journal.map((e) => e.type)).not.toContain("effect_recorded");
      expect(s.journal.at(-1)).toMatchObject({ type: "crash_injected", stepId: id });
      expect(s.journal.at(-1)?.data).toMatchObject({ point: "after_send" });
      expect(buildView(s, { nowMs: env.clock.now(), policy: env.policy }).banners.find((b) => b.kind === "crashed")?.text).toBe(CRASHED_AFTER_SEND_TEXT);
      // the model has not been told yet
      expect(s.messages.at(-1)?.role).toBe("assistant");

      s = await env.apply(s, { action: "retry" });
      expect(env.writeCalls()).toHaveLength(2);
      expect(env.writeCalls()[1].result?.structured).toMatchObject({ deduplicated: true });
      expect(s.effects).toHaveLength(1);
      expect(s.journal.find((e) => e.type === "reconcile")?.data).toMatchObject({ found: true });
      expect(s.journal.find((e) => e.type === "effect_recorded")?.data).toMatchObject({ tool, resultId: IDS[tool], deduplicated: true });
      expect(s.steps.find((x) => x.id === id)).toMatchObject({ status: "recorded", deduplicated: true });
      expect(s.status).toBe("done");
      // the model is told once, with the real record
      expect(resultsOf(s.messages[2]).w1.is_error).toBe(false);
      expect(resultsOf(s.messages[2]).w1.content).toContain(IDS[tool]);
      expectWritesApproved(env.calls, s);
    });
  }

  it("AC-08: the armed crash fires on the NEXT write only", async () => {
    const t = goodProposal("board.create_task");
    const m = goodProposal("notify.send_message");
    const driver = scriptedDriver([
      step("a", planCall(["board.create_task", "notify.send_message"]), call("tracker__get_issue", { id: "FF-2214" }, "r1"), call("board__create_task", t.args, "w1")),
      step("b", call("notify__send_message", m.args, "w2")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.apply(s, { action: "arm_crash", point: "after_send" });
    s = await env.approve(s, env.gateOf(s));
    s = await env.apply(s, { action: "retry" });
    expect(s.status).toBe("awaiting_approval");
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("stopped");
    expect(s.journal.filter((e) => e.type === "crash_injected")).toHaveLength(1);
    expect(s.effects).toHaveLength(2);
  });

  it("AC-08: retry needs a crashed run; arm_crash is refused on a crashed or finished run; advance on a crashed run is refused", async () => {
    const env = setup("notify.send_message");
    let s = await env.begin();
    await expect(env.apply(s, { action: "retry" })).rejects.toMatchObject({ code: "not_crashed" });
    s = await env.apply(s, { action: "arm_crash", point: "before_send" });
    s = await env.approve(s, env.gateOf(s));
    await expect(env.apply(s, { action: "arm_crash", point: "after_send" })).rejects.toMatchObject({ code: "cannot_arm" });
    await expect(env.advance(s)).rejects.toMatchObject({ code: "crashed" });
    s = await env.apply(s, { action: "retry" });
    await expect(env.apply(s, { action: "retry" })).rejects.toMatchObject({ code: "not_crashed" });
    await expect(env.advance(s)).rejects.toMatchObject({ code: "run_ended" });
    await expect(env.apply(s, { action: "arm_crash", point: "after_send" })).rejects.toMatchObject({ code: "cannot_arm" });
  });

  it("AC-08: the document after a crash survives a round trip through JSON and a fresh engine and host (nothing is held in memory)", async () => {
    const env = setup("board.create_task");
    let s = await env.begin();
    s = await env.apply(s, { action: "arm_crash", point: "after_send" });
    s = await env.approve(s, env.gateOf(s));
    // env.apply sends the state through JSON and builds a new host from state.effects every time
    s = await env.apply(s, { action: "retry" });
    expect(s.effects).toHaveLength(1);
    expect(s.effects[0].record).toMatchObject({ id: "BRD-0945", deduplicated: false });
  });
});
