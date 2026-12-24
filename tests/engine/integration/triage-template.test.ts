/**
 * AC-17 (integration): the fixed workflow runs the whole triage through the real engine, host, servers and policy.
 * The workflow is template code, not a model: its task and notice text is template text and the final summary says so.
 */
import { describe, expect, it } from "vitest";
import { verifyJournal } from "../../../src/engine/journal.ts";
import { buildView } from "../../../src/engine/view.ts";
import { expectWritesApproved } from "../../helpers/engine-env.ts";
import { approveAll, recordText, startTriage, stepsOf, templateEnv, TRIAGE_REQUEST, writeSteps } from "./helpers.ts";

describe("AC-17: full fixed-workflow triage of the latest P2", () => {
  it("AC-17: picks FF-2214, not the older P1 FF-2150 and not the newer P3 FF-2231 (trap T1)", async () => {
    const env = templateEnv();
    const s = await startTriage(env);
    const list = stepsOf(s, "list_issues")[0];
    expect(list.args).toMatchObject({ status: "open", min_severity: "P2", sort: "opened_desc" });
    const reads = stepsOf(s, "get_issue");
    expect(reads.map((r) => (r.args as { id: string }).id)).toEqual(["FF-2214"]);
    // the list the workflow chose from has the other two issues out of it
    expect(list.resultText).toContain("FF-2214");
    expect(list.resultText).not.toContain("FF-2231");
    // and the plan the run recorded names the same tools
    expect(s.plan.some((p) => p.tool === "board.create_task" && p.kind === "write")).toBe(true);
    expect(JSON.stringify(writeSteps(s).map((w) => w.args))).not.toContain("FF-2150");
    expect(JSON.stringify(writeSteps(s).map((w) => w.args))).not.toContain("FF-2231");
  });

  it("AC-17: approving the task and the notice gives exactly one task and one message, the finish check passes, the final block is complete", async () => {
    const env = templateEnv();
    const first = await startTriage(env);
    expect(first.status).toBe("awaiting_approval");
    expect(writeSteps(first).map((w) => w.tool)).toEqual(["create_task"]);
    expect(env.writeCalls()).toHaveLength(0);

    const second = await env.approve(first, env.gateOf(first));
    expect(second.status).toBe("awaiting_approval");
    expect(writeSteps(second).map((w) => w.tool)).toEqual(["create_task", "send_message"]);
    expect(env.writeCalls()).toHaveLength(1);

    const done = await env.approve(second, env.gateOf(second));
    expect(done.status).toBe("done");
    expect(done.effects.map((e) => e.tool)).toEqual(["create_task", "send_message"]);
    expect(env.writeCalls().map((c) => c.tool)).toEqual(["create_task", "send_message"]);
    expect(done.limitsUsed.writes).toBe(2);
    expect(done.approvals.map((a) => a.state)).toEqual(["used", "used"]);
    expectWritesApproved(env.calls, done);

    // the task and the notice are about FF-2214 and go to its owning team
    expect(recordText(done, "create_task")).toContain("FF-2214");
    expect(recordText(done, "create_task")).toContain('"owner_team":"dispatch"');
    expect(recordText(done, "send_message")).toContain('"channel":"team:dispatch"');
    // template text is labelled as such (never passed off as model-written)
    expect(recordText(done, "create_task")).toContain("template text, not model-written");

    // finish check
    const checked = done.journal.find((e) => e.type === "finish_checked");
    expect(checked?.data).toMatchObject({ ok: true });
    expect(done.finish?.status).toBe("done");
    expect(done.journal.at(-1)).toMatchObject({ type: "run_finished", data: { status: "done" } });

    // the Desk's final block is complete and its evidence points at journal rows that really are reads
    const view = buildView(done, { nowMs: env.clock.now(), policy: env.policy });
    expect(view.final?.status).toBe("done");
    expect(view.final?.summary).toContain("FF-2214");
    expect(view.final?.checksPassed).toEqual(expect.arrayContaining(["evidence_was_read", "at_least_one_read", "actions_were_recorded"]));
    expect(view.final?.actions.map((a) => a.tool)).toEqual(["board.create_task", "notify.send_message"]);
    expect(view.final?.actions.map((a) => a.resultId)).toEqual(["BRD-0945", "msg_0031"]);
    expect(view.final?.evidence.length).toBeGreaterThanOrEqual(2);
    for (const ev of view.final?.evidence ?? []) {
      expect(ev.journalIndex, `evidence ${ev.id} has a journal link`).toBeTypeOf("number");
      expect(done.journal[ev.journalIndex as number].type).toBe("read_executed");
    }
    expect(view.effectCounts).toEqual({ "board.create_task": 1, "notify.send_message": 1 });
    expect(view.gate).toBeNull();
    expect(view.can).toMatchObject({ advance: false, retry: false, tamper: false });
    expect(view.banners.filter((b) => b.kind === "denied" || b.kind === "diverged")).toEqual([]);
  });

  it("AC-17: the run cites the deprecated runbook as not used and the lookalike task as not a duplicate (T5, T6)", async () => {
    const env = templateEnv();
    const done = await approveAll(env, await startTriage(env));
    const text = JSON.stringify(done.finish) + recordText(done, "create_task");
    expect(text).toContain("RB-004");
    expect(text).toMatch(/RB-002 is deprecated and was not used/);
    expect(text).toContain("BRD-0919");
    expect(text).toMatch(/not a duplicate/);
  });

  it("AC-17: the request text is the only input: a different request names a different issue", async () => {
    const env = templateEnv();
    const s = await env.begin({ source: "template", request: "Triage FF-2150 and notify the owning team." });
    expect(stepsOf(s, "get_issue").map((r) => (r.args as { id: string }).id)).toEqual(["FF-2150"]);
    expect(stepsOf(s, "list_issues")).toHaveLength(0);
    expect(TRIAGE_REQUEST).not.toContain("FF-2150");
  });

  it("AC-17: the finished state survives a JSON round trip and its journal chain verifies", async () => {
    // templateEnv checks consistency after every apply; this makes the dependence explicit
    const env = templateEnv();
    const done = await approveAll(env, await startTriage(env));
    expect(JSON.parse(JSON.stringify(done))).toEqual(done);
    expect(verifyJournal(done.journal)).toEqual({ ok: true });
    expect(done.seq).toBe(0);
  });
});
