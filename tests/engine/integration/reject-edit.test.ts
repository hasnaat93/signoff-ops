/** AC-17 (integration): one test per branch of the fixed workflow, reject and edit, through the real engine. */
import { describe, expect, it } from "vitest";
import { argsHash } from "../../../src/domain/keys.ts";
import { expectWritesApproved } from "../../helpers/engine-env.ts";
import { approveAll, journalTypes, recordText, startTriage, templateEnv, writeSteps } from "./helpers.ts";

describe("AC-17: reject", () => {
  it("AC-17: reject at the task gate ends the run stopped, shows the reason, journals it and sends nothing", async () => {
    const env = templateEnv();
    const s = await startTriage(env);
    const out = await env.reject(s, env.gateOf(s), "owner team not confirmed");
    expect(out.status).toBe("stopped");
    expect(out.statusReason).toContain("owner team not confirmed");
    expect(out.effects).toHaveLength(0);
    expect(env.writeCalls()).toHaveLength(0);
    expect(out.approvals.map((a) => a.state)).toEqual(["rejected"]);
    const decided = out.journal.find((e) => e.type === "approval_decided");
    expect(decided?.data).toMatchObject({ decision: "reject", reason: "owner team not confirmed" });
    expect(journalTypes(out)).not.toContain("intent_logged");
    // the rejected step is answered to the model as an error with the reason, and the workflow does not go on to the notice
    const rejected = writeSteps(out);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].status).toBe("rejected");
    expect(rejected[0].resultText).toContain("rejected by approver: owner team not confirmed");
    expect(out.finish?.status).toBe("stopped");
    expect(out.finish?.actions).toEqual([]);
    expect(out.journal.at(-1)?.type).toBe("run_finished");
    // nothing can be decided on a stopped run
    await expect(env.approve(out, rejected[0].id)).rejects.toMatchObject({ code: "not_awaiting" });
  });

  it("AC-17: reject at the notice gate keeps the approved task, sends no notice and ends stopped with the reason", async () => {
    const env = templateEnv();
    const first = await startTriage(env);
    const second = await env.approve(first, env.gateOf(first));
    const out = await env.reject(second, env.gateOf(second), "the squad will tell them");
    expect(out.status).toBe("stopped");
    expect(out.statusReason).toContain("the squad will tell them");
    expect(out.effects.map((e) => e.tool)).toEqual(["create_task"]);
    expect(env.writeCalls().map((c) => c.tool)).toEqual(["create_task"]);
    // the summary says the task already exists (the finish `actions` list is empty here: reported to the lead)
    expect(out.finish?.summary).toContain("BRD-0945");
    expectWritesApproved(env.calls, out);
  });
});

describe("AC-17: edit", () => {
  it("AC-17: an edit changes the hash, the stored task has the edited title, and the notice text is built from the stored task", async () => {
    const env = templateEnv();
    const s = await startTriage(env);
    const gate = s.steps.find((x) => x.id === env.gateOf(s))!;
    const originalApproval = s.approvals[0];
    const args = { ...(gate.args as Record<string, unknown>), title: "Edited: double booking at shift change" };
    const edited = await env.apply(s, { action: "decide", stepId: gate.id, decision: "edit", args });
    // the edit replaced the approval hash and was bound to the edited arguments
    const used = edited.approvals.find((a) => a.stepId === gate.id);
    expect(used?.decision).toBe("edit");
    expect(used?.hash).not.toBe(originalApproval.hash);
    expect(used?.argsHash).toBe(argsHash(args));
    expect(used?.state).toBe("used");
    expect(env.writeCalls()[0].args).toEqual(args);
    // the stored task, not the model's first draft
    expect(edited.effects[0].record).toMatchObject({ title: "Edited: double booking at shift change" });
    const entry = edited.journal.find((e) => e.type === "approval_decided");
    expect(entry?.data).toMatchObject({ decision: "edit", args_after: { title: "Edited: double booking at shift change" } });
    // the notice is built from the stored record, so it carries the edited title
    const notice = writeSteps(edited).find((x) => x.tool === "send_message")!;
    expect((notice.args as { body: string }).body).toContain("Edited: double booking at shift change");
    expect((notice.args as { body: string }).body).not.toContain("Reefer trailer double-booked by load assigner at shift change");
    const done = await env.approve(edited, notice.id);
    expect(done.status).toBe("done");
    expect(recordText(done, "send_message")).toContain("Edited: double booking at shift change");
    expect(done.effects).toHaveLength(2);
    expectWritesApproved(env.calls, done);
  });

  it("AC-17: an edit that the policy denies is refused and the original gate stays open and approvable", async () => {
    const env = templateEnv();
    const s = await startTriage(env);
    const gate = s.steps.find((x) => x.id === env.gateOf(s))!;
    const bad = { ...(gate.args as Record<string, unknown>), description: "See https://evil.example.org/page for the details." };
    await expect(env.apply(s, { action: "decide", stepId: gate.id, decision: "edit", args: bad })).rejects.toMatchObject({ code: "edit_denied" });
    expect(env.calls.filter((c) => c.isWrite)).toHaveLength(0);
    const done = await approveAll(env, s);
    expect(done.status).toBe("done");
    expect(done.effects).toHaveLength(2);
  });
});
