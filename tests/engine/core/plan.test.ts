import { describe, expect, it } from "vitest";
import { makeEnv } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";
import { GOOD_ARGS } from "../../servers/helpers.ts";

const TASK = { ...GOOD_ARGS["board.create_task"], links: ["FF-2214"] };

describe("AC-03: the plan is recorded before the first write and statuses update", () => {
  it("AC-03: a write proposed without a plan is answered with an error and reaches no gate", async () => {
    const driver = scriptedDriver([
      step("propose first", call("board__create_task", TASK, "w1")),
      step("plan then propose", planCall(["board.create_task"]), call("board__create_task", TASK, "w2")),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    const first = s.steps[0];
    expect(first.status).toBe("failed");
    expect(first.error?.code).toBe("PLAN_REQUIRED");
    expect(first.resultText).toMatch(/host__submit_plan/);
    // the model was told, as an error result in the message that followed step 1
    const told = resultsOf(s.messages[2]);
    expect(told.w1.is_error).toBe(true);
    // the run went on to the second model step and stopped at the gate there; the plan came first in the journal
    expect(s.status).toBe("awaiting_approval");
    expect(s.approvals).toHaveLength(1);
    expect(s.approvals[0].stepId).toBe("s3");
    const types = s.journal.map((e) => e.type);
    expect(types.indexOf("plan_recorded")).toBeLessThan(types.indexOf("approval_requested"));
    expect(env.writeCalls()).toHaveLength(0);
  });

  it("AC-03: plan steps move planned -> running -> done as the tools run, and unfinished ones are skipped at the end", async () => {
    const driver = scriptedDriver([
      step("plan and read", planCall(["tracker.get_issue", "board.create_task", "notify.send_message"]), call("tracker__get_issue", { id: "FF-2214" }, "r1")),
      step("propose", call("board__create_task", TASK, "w1")),
      step("finish", finishCall({ status: "done", summary: "Created.", evidence: ["FF-2214"], actions: [{ tool: "board.create_task", result_id: "BRD-0945" }] })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    expect(s.status).toBe("awaiting_approval");
    expect(s.plan.map((p) => [p.tool, p.status])).toEqual([
      ["tracker.get_issue", "done"],
      ["board.create_task", "running"],
      ["notify.send_message", "planned"],
    ]);
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("done");
    expect(s.plan.map((p) => p.status)).toEqual(["done", "done", "skipped"]);
  });

  it("AC-03: submit_plan again amends the plan, keeps the status of steps with the same id, and is journaled", async () => {
    const driver = scriptedDriver([
      step("plan and read", planCall(["tracker.get_issue"]), call("tracker__get_issue", { id: "FF-2214" })),
      step("amend", call("host__submit_plan", { goal: "Amended", steps: [{ id: "p1", description: "Read", kind: "read", tool: "tracker__get_issue" }, { id: "p2", description: "Then more", kind: "read", tool: "tracker.search_docs" }] })),
      step("end", finishCall({ summary: "Done.", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("done");
    expect(s.journal.filter((e) => e.type === "plan_recorded")).toHaveLength(2);
    expect((s.journal.filter((e) => e.type === "plan_recorded")[1].data as { amended: boolean }).amended).toBe(true);
    // p1 was done before the amendment and keeps that status; the double-underscore tool name is stored in its dotted form
    expect(s.plan[0]).toMatchObject({ id: "p1", tool: "tracker.get_issue", status: "done" });
  });

  it("AC-03: an invalid plan is a repairable error, not a crash", async () => {
    const driver = scriptedDriver([
      step("bad plan", call("host__submit_plan", { goal: "", steps: [] }, "p")),
      step("end", finishCall({ status: "stopped", summary: "Stopping." })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.plan).toHaveLength(0);
    const told = resultsOf(s.messages[2]).p;
    expect(told.is_error).toBe(true);
    expect(told.content).toMatch(/invalid plan/);
    expect(s.status).toBe("stopped");
  });
});
