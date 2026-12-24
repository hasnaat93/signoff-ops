import { describe, expect, it } from "vitest";
import { expectWritesApproved, goodProposal, makeEnv } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const NOT_EXECUTED = "not executed: awaiting approval earlier in this turn";

describe("AC-04: parallel calls with a gate in the middle", () => {
  it("AC-04: read, write, read in one turn: the first read runs, the write gates, the last is answered 'not executed'; one result message, in call order, after the gate resolves", async () => {
    const t = goodProposal("board.create_task");
    const driver = scriptedDriver([
      step("turn", planCall(["board.create_task"]), call("tracker__get_issue", { id: "FF-2214" }, "a"), call("board__create_task", t.args, "b"), call("tracker__get_issue", { id: "FF-2150" }, "c")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    expect(s.status).toBe("awaiting_approval");
    expect(env.calls.map((c) => c.args.id)).toEqual(["FF-2214"]);
    expect(s.steps.map((x) => x.status)).toEqual(["executed", "executed", "awaiting_approval", "not_executed"]);
    // while the gate is open the model has NOT been given a partial result message
    expect(s.messages).toHaveLength(2);
    expect(s.messages.at(-1)?.role).toBe("assistant");
    expect(driver.contexts).toHaveLength(1);

    s = await env.approve(s, env.gateOf(s));
    expect(s.messages).toHaveLength(5);
    const results = resultsOf(s.messages[2]);
    expect(Object.keys(results)).toEqual([expect.any(String), "a", "b", "c"]);
    expect(results.b).toMatchObject({ is_error: false });
    expect(results.b.content).toContain("BRD-0945");
    expect(results.c).toEqual({ is_error: true, content: NOT_EXECUTED });
    expect(s.messages[2].content.every((b) => b.type === "tool_result")).toBe(true);
    // the skipped call never touched the service, and the journal says it was not executed
    expect(env.calls.map((c) => c.args.id).filter(Boolean)).toEqual(["FF-2214"]);
    expect(s.journal.some((e) => e.stepId === "s4" && (e.data as { notExecuted?: boolean }).notExecuted === true)).toBe(true);
    expectWritesApproved(env.calls, s);
  });

  it("AC-04: two writes in one turn: only the first is proposed; the second is answered 'not executed' and is not counted against maxPerRun", async () => {
    const t = goodProposal("board.create_task");
    const m = goodProposal("notify.send_message");
    const driver = scriptedDriver([
      step("turn", planCall(["board.create_task", "notify.send_message"]), call("board__create_task", t.args, "w1"), call("notify__send_message", m.args, "w2")),
      step("again", call("notify__send_message", m.args, "w3")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    expect(s.approvals).toHaveLength(1);
    s = await env.approve(s, env.gateOf(s));
    expect(resultsOf(s.messages[2]).w2).toEqual({ is_error: true, content: NOT_EXECUTED });
    // the model re-proposes the notice in the next turn and it gets its own gate
    expect(s.status).toBe("awaiting_approval");
    expect(s.steps.at(-1)).toMatchObject({ callId: "w3", status: "awaiting_approval" });
    expect(env.writeCalls()).toHaveLength(1);
  });

  it("AC-04: after a reject the rest of the turn is still answered, in order, in one message", async () => {
    const t = goodProposal("board.create_task");
    const driver = scriptedDriver([
      step("turn", planCall(["board.create_task"]), call("board__create_task", t.args, "b"), call("tracker__get_issue", { id: "FF-2214" }, "c")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.reject(s, env.gateOf(s), "no");
    const results = resultsOf(s.messages[2]);
    expect(Object.keys(results).slice(1)).toEqual(["b", "c"]);
    expect(results.b).toEqual({ is_error: true, content: "rejected by approver: no" });
    expect(results.c.content).toBe(NOT_EXECUTED);
  });
});
