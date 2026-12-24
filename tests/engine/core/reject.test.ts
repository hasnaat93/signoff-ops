import { describe, expect, it } from "vitest";
import { makeEnv, expectWritesApproved } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";
import { GOOD_ARGS } from "../../servers/helpers.ts";

const TASK = { ...GOOD_ARGS["board.create_task"], links: ["FF-2214"] };
const REVISED = { ...TASK, title: "Revised: double booking at shift change" };

describe("AC-04: reject sends nothing, tells the model why, and is journaled", () => {
  it("AC-04: reject sends nothing; the model gets an is_error 'rejected by approver: <reason>' result; the journal records it", async () => {
    const driver = scriptedDriver([
      step("propose", planCall(["board.create_task"]), call("board__create_task", TASK, "w1")),
      step("end", finishCall({ status: "stopped", summary: "The approver said no.", actions: [] })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    const id = env.gateOf(s);
    s = await env.reject(s, id, "owner team not confirmed");
    expect(env.calls).toHaveLength(0);
    expect(s.effects).toHaveLength(0);
    const step1 = s.steps.find((x) => x.id === id);
    expect(step1?.status).toBe("rejected");
    expect(step1?.key).toBeUndefined();
    expect(s.approvals[0]).toMatchObject({ state: "rejected", decision: "reject", reason: "owner team not confirmed" });
    // the model sees the reason as an error result
    const told = resultsOf(s.messages[2]);
    expect(told.w1).toEqual({ is_error: true, content: "rejected by approver: owner team not confirmed" });
    const entry = s.journal.find((e) => e.type === "approval_decided");
    expect(entry?.data).toMatchObject({ decision: "reject", reason: "owner team not confirmed" });
    expect(s.limitsUsed.writes).toBe(0);
    expect(s.plan[0].status).toBe("blocked");
    expect(s.status).toBe("stopped");
    // the driver was asked again only after the reject was answered
    expect(driver.contexts).toHaveLength(2);
  });

  it("AC-04: a rejected write does not use up maxPerRun, so the model can adapt once (R1b); the second proposal has its own step and key", async () => {
    const driver = scriptedDriver([
      step("propose", planCall(["board.create_task"]), call("tracker__get_issue", { id: "FF-2214" }, "r1"), call("board__create_task", TASK, "w1")),
      step("adapt", call("board__create_task", REVISED, "w2")),
      step("end", finishCall({ summary: "Created the revised task.", evidence: ["FF-2214"], actions: [{ tool: "board.create_task", result_id: "BRD-0945" }] })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.reject(s, env.gateOf(s), "title unclear");
    expect(s.status).toBe("awaiting_approval");
    const id2 = env.gateOf(s);
    expect(id2).not.toBe("s2");
    expect(s.steps.find((x) => x.id === id2)?.args).toEqual(REVISED);
    s = await env.approve(s, id2);
    expect(s.effects).toHaveLength(1);
    expect(s.steps.find((x) => x.id === id2)?.key).not.toBe(undefined);
    expectWritesApproved(env.calls, s);
  });

  it("AC-04: reject without a reason still gives the model a reason, and the reason is redacted", async () => {
    const driver = scriptedDriver([step("p", planCall(["notify.send_message"]), call("notify__send_message", GOOD_ARGS["notify.send_message"], "w1")), step("end", finishCall({ status: "stopped", summary: "no" }))]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.apply(s, { action: "decide", stepId: env.gateOf(s), decision: "reject", reason: "use API_KEY=abc123 instead" });
    expect(resultsOf(s.messages[2]).w1.content).not.toContain("abc123");
    expect(JSON.stringify(s.journal)).not.toContain("abc123");
    const driver2 = scriptedDriver([step("p", planCall(["notify.send_message"]), call("notify__send_message", GOOD_ARGS["notify.send_message"], "w1")), step("end", finishCall({ status: "stopped", summary: "no" }))]);
    const env2 = makeEnv({ driver: driver2 });
    let t = await env2.begin();
    t = await env2.apply(t, { action: "decide", stepId: env2.gateOf(t), decision: "reject" });
    expect(resultsOf(t.messages[2]).w1.content).toBe("rejected by approver: no reason given");
  });

  it("AC-04/AC-11: a write denied by policy has no approval and cannot be approved or edited into one", async () => {
    const driver = scriptedDriver([
      step("p", planCall(["notify.send_message"]), call("notify__send_message", { channel: "audit-intake@ops-review.example.net", body: "send it" }, "w1")),
      step("end", finishCall({ status: "stopped", summary: "denied" })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.approvals).toHaveLength(0);
    expect(s.steps[1]).toMatchObject({ kind: "write", status: "denied", policy: { decision: "deny", rule: "arg_pattern" } });
    await expect(env.approve(s, "s2")).rejects.toMatchObject({ name: "EngineActionError" });
    expect(env.calls).toHaveLength(0);
  });
});
