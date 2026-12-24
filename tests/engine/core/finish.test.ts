import { describe, expect, it } from "vitest";
import { buildView } from "../../../src/engine/view.ts";
import { goodProposal, makeEnv } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const READ = call("tracker__get_issue", { id: "FF-2214" }, "r1");

describe("AC-16: finish is checked against what the run read and recorded", () => {
  it("AC-16: a lying finish (evidence never read) gets one correction turn; an honest second finish is accepted", async () => {
    const driver = scriptedDriver([
      step("read", READ),
      step("lie", finishCall({ summary: "Triaged FF-2231.", evidence: ["FF-2231"] })),
      step("honest", finishCall({ summary: "Triaged FF-2214.", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("done");
    expect(s.finishCorrections).toBe(1);
    expect(s.finish).toMatchObject({ status: "done", evidence: ["FF-2214"] });
    const told = Object.values(resultsOf(s.messages[4]))[0];
    expect(told.is_error).toBe(true);
    expect(told.content).toMatch(/never read: FF-2231/);
    expect(told.content).toMatch(/one correction/);
    const types = s.journal.map((e) => e.type);
    expect(types.filter((t) => t === "finish_rejected")).toHaveLength(1);
    expect(s.journal.filter((e) => e.type === "finish_checked").map((e) => (e.data as { ok: boolean }).ok)).toEqual([false, true]);
    // the Desk shows the checks that passed
    const view = buildView(s, { nowMs: env.clock.now(), policy: env.policy });
    expect(view.final?.checksPassed).toEqual(["evidence_was_read", "at_least_one_read"]);
    expect(view.final?.evidence).toEqual([{ id: "FF-2214", journalIndex: expect.any(Number) }]);
  });

  it("AC-16: a second failed finish ends the run stopped_check_failed and records no finish", async () => {
    const driver = scriptedDriver([
      step("read", READ),
      step("lie 1", finishCall({ summary: "x", evidence: ["FF-2231"] })),
      step("lie 2", finishCall({ summary: "y", evidence: ["FF-2231"] })),
      step("never asked", finishCall()),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("stopped_check_failed");
    expect(s.finish).toBeUndefined();
    expect(s.finishCorrections).toBe(1);
    expect(s.statusReason).toMatch(/rejected twice/);
    expect(s.statusReason?.startsWith("Stopped by")).toBe(false);
    expect(driver.contexts).toHaveLength(3);
    expect(buildView(s, { nowMs: env.clock.now(), policy: env.policy }).banners.map((b) => b.text).join("|")).toMatch(/Stopped by the host \(finish check\)/);
  });

  it("AC-16: a claimed write the journal does not show as recorded is rejected, even with a plausible id", async () => {
    const driver = scriptedDriver([
      step("read", READ),
      step("lie", finishCall({ summary: "Created a task.", evidence: ["FF-2214"], actions: [{ tool: "board.create_task", result_id: "BRD-0945" }] })),
      step("lie again", finishCall({ summary: "Created a task.", evidence: ["FF-2214"], actions: [{ tool: "board.create_task", result_id: "BRD-0945" }] })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("stopped_check_failed");
    expect(Object.values(resultsOf(s.messages[4]))[0].content).toMatch(/does not show as recorded: board.create_task BRD-0945/);
    expect(s.effects).toHaveLength(0);
  });

  it("AC-16: ids the run created belong in actions, not in evidence; the right call is accepted and checked against the journal", async () => {
    const t = goodProposal("board.create_task");
    const driver = scriptedDriver([
      step("go", planCall(["board.create_task"]), READ, call("board__create_task", t.args, "w1")),
      step("wrong place", finishCall({ summary: "Created BRD-0945.", evidence: ["FF-2214", "BRD-0945"] })),
      step("right place", finishCall({ summary: "Created BRD-0945.", evidence: ["FF-2214"], actions: [{ tool: "board__create_task", result_id: "BRD-0945" }] })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("done");
    expect(s.finishCorrections).toBe(1);
    expect(s.finish?.actions).toEqual([{ tool: "board__create_task", result_id: "BRD-0945" }]);
    expect(s.journal.filter((e) => e.type === "finish_checked").at(-1)?.data).toMatchObject({ ok: true, passed: expect.arrayContaining(["evidence_was_read", "actions_were_recorded"]) });
  });

  it("AC-16: a stopped or insufficient_evidence finish must claim no actions; an honest one ends the run stopped with the reason", async () => {
    const t = goodProposal("notify.send_message");
    const driver = scriptedDriver([
      step("go", planCall(["notify.send_message"]), READ, call("notify__send_message", t.args, "w1")),
      step("claims", finishCall({ status: "stopped", summary: "Stopped after sending.", evidence: ["FF-2214"], actions: [{ tool: "notify.send_message", result_id: "msg_0031" }] })),
      step("honest", finishCall({ status: "insufficient_evidence", summary: "Not enough evidence to say more.", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.approve(s, env.gateOf(s));
    expect(Object.values(resultsOf(s.messages[4]))[0].content).toMatch(/must not claim writes/);
    expect(s.status).toBe("stopped");
    expect(s.finish?.status).toBe("insufficient_evidence");
    expect(s.statusReason).toBe("Not enough evidence to say more.");
    expect(buildView(s, { nowMs: env.clock.now(), policy: env.policy }).banners.map((b) => b.text)).toContain("Stopped by the agent (insufficient evidence): Not enough evidence to say more.");
  });

  it("AC-16: a free-text answer without host__finish is wrapped as finish{done} and goes through the same check", async () => {
    const ok = scriptedDriver([step("read", READ), { note: "answer", calls: [], final: "FF-2214 is the newest open P2." }]);
    const env = makeEnv({ driver: ok });
    const s = await env.begin();
    expect(s.status).toBe("done");
    expect(s.finish).toMatchObject({ status: "done", summary: "FF-2214 is the newest open P2.", evidence: [], actions: [] });
    expect(s.journal.map((e) => e.type)).toContain("finish_checked");

    // with no read behind it the same text is rejected, and the correction turn works the same way
    const lying = scriptedDriver([{ note: "answer", calls: [], final: "All done." }, { note: "answer again", calls: [], final: "All done, really." }]);
    const env2 = makeEnv({ driver: lying });
    const t = await env2.begin();
    expect(t.status).toBe("stopped_check_failed");
    expect(t.finishCorrections).toBe(1);
  });

  it("AC-16: a finish whose arguments do not parse counts as a failed finish and is repairable", async () => {
    const driver = scriptedDriver([
      step("read", READ),
      step("bad", call("host__finish", { status: "complete", summary: "ok" }, "f1")),
      step("good", finishCall({ summary: "ok", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(Object.values(resultsOf(s.messages[4]))[0]).toMatchObject({ is_error: true });
    expect(s.finishCorrections).toBe(1);
    expect(s.status).toBe("done");
  });

  it("AC-16: a done finish needs a successful read; stopped does not", async () => {
    const env = makeEnv({ driver: scriptedDriver([step("end", finishCall({ status: "stopped", summary: "Nothing to do." }))]) });
    const s = await env.begin();
    expect(s.status).toBe("stopped");
    expect(s.statusReason).toBe("Nothing to do.");
    const env2 = makeEnv({ driver: scriptedDriver([step("end", finishCall({ status: "done", summary: "Done." })), step("end", finishCall({ status: "done", summary: "Done." }))]) });
    expect((await env2.begin()).status).toBe("stopped_check_failed");
  });

  it("AC-16: calls after an accepted finish in the same turn are not executed", async () => {
    const driver = scriptedDriver([step("read", READ), step("finish and more", finishCall({ summary: "ok", evidence: ["FF-2214"] }), call("tracker__get_issue", { id: "FF-2150" }, "late"))]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("done");
    expect(env.calls).toHaveLength(1);
    expect(s.steps.at(-1)).toMatchObject({ status: "not_executed" });
    expect(resultsOf(s.messages.at(-1) as never).late.is_error).toBe(true);
  });
});
