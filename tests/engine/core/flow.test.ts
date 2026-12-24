import { describe, expect, it } from "vitest";
import { idempotencyKey } from "../../../src/domain/keys.ts";
import { makeEnv } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";
import { GOOD_ARGS } from "../../servers/helpers.ts";

const TASK = { ...GOOD_ARGS["board.create_task"], links: ["FF-2214"] };
const MSG = { channel: "team:dispatch", body: "FF-2214 needs a look at shift change. Task BRD-0945 is on the board." };

describe("the whole scenario through the engine", () => {
  it("AC-03/AC-04: reads run free, each write stops at a gate, effects are recorded once, finish is checked", async () => {
    const driver = scriptedDriver([
      step("read", planCall(["tracker.get_issue", "board.create_task", "notify.send_message"]), call("tracker__list_issues", { min_severity: "P2", limit: 3 }, "r0")),
      step("read more", call("tracker__get_issue", { id: "FF-2214" }, "r1"), call("tracker__search_docs", { query: "load assigner" }, "r2"), call("board__search_tasks", { query: "double booking" }, "r3")),
      step("propose task", call("board__create_task", TASK, "w1")),
      step("propose notice", call("notify__send_message", MSG, "w2")),
      step("finish", finishCall({ summary: "Task and notice created.", evidence: ["FF-2214"], actions: [{ tool: "board.create_task", result_id: "BRD-0945" }, { tool: "notify.send_message", result_id: "msg_0031" }] })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    expect(s.status).toBe("awaiting_approval");
    expect(env.writeCalls()).toHaveLength(0);
    expect(s.effects).toHaveLength(0);
    const g1 = env.gateOf(s);
    s = await env.approve(s, g1);
    expect(s.status).toBe("awaiting_approval");
    expect(s.effects.map((e) => e.tool)).toEqual(["create_task"]);
    const g2 = env.gateOf(s);
    expect(g2).not.toBe(g1);
    s = await env.approve(s, g2);
    expect(s.status).toBe("done");
    expect(s.effects.map((e) => e.tool)).toEqual(["create_task", "send_message"]);
    expect(s.finish?.status).toBe("done");
    const types = s.journal.map((e) => e.type);
    for (const t of ["run_started", "plan_recorded", "model_step", "tool_proposed", "policy_decision", "read_executed", "approval_requested", "approval_decided", "intent_logged", "effect_recorded", "finish_checked", "run_finished"] as const) {
      expect(types).toContain(t);
    }
    // keys: derived by the host, sent once each, same as in the ledger
    const writes = env.writeCalls();
    expect(writes).toHaveLength(2);
    expect(writes[0].idempotencyKey).toBe(idempotencyKey(s.runId, "s6", "board", "create_task"));
    expect(s.effects[0].key).toBe(writes[0].idempotencyKey);
    // every tool_result of one model step is in ONE user message, in call order
    const m = resultsOf(s.messages[4]);
    expect(Object.keys(m)).toEqual(["r1", "r2", "r3"]);
    expect(s.limitsUsed).toEqual({ modelSteps: 5, toolCalls: 7, reads: 4, writes: 2 });
  });
});
