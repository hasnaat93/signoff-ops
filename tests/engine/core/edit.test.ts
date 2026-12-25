import { describe, expect, it } from "vitest";
import { argsHash } from "../../../src/domain/keys.ts";
import { expectWritesApproved, goodProposal, makeEnv, modelNameOf } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

function setup(tool: "board.create_task" | "notify.send_message" | "tracker.add_comment", source: "template" | "recorded" = "template") {
  const p = goodProposal(tool);
  const driver = scriptedDriver([step("propose", planCall([tool]), call(modelNameOf(tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
  const env = makeEnv({ driver });
  return { p, env, begin: () => env.begin({ source, ...(source === "recorded" ? { recordedId: "R1" as const } : {}) }) };
}

describe("AC-04/AC-05: edit re-validates, re-checks policy, and changes the hash", () => {
  it("AC-05: an edit sends the edited arguments under a new hash; the step and the key stay the same", async () => {
    const { env, begin } = setup("notify.send_message");
    let s = await begin();
    const id = env.gateOf(s);
    const before = s.approvals[0];
    s = await env.apply(s, { action: "decide", stepId: id, decision: "edit", args: { channel: "team:driver-app", body: "FF-2214: please check the shift import." }, hold: true });
    const edited = s.approvals[0];
    expect(edited).toMatchObject({ state: "approved", decision: "edit", previousHash: before.hash });
    expect(edited.hash).not.toBe(before.hash);
    expect(edited.argsHash).toBe(argsHash({ channel: "team:driver-app", body: "FF-2214: please check the shift import." }));
    expect(edited.expiresAt).toBe(before.expiresAt);
    const entry = s.journal.find((e) => e.type === "approval_decided");
    expect(entry?.data).toMatchObject({ decision: "edit", args_before: { channel: "team:dispatch" }, args_after: { channel: "team:driver-app" } });
    s = await env.advance(s);
    // what was sent and stored is the edited text, once, under the key of the original step
    expect(env.writeCalls()).toHaveLength(1);
    expect(env.writeCalls()[0].args).toEqual({ channel: "team:driver-app", body: "FF-2214: please check the shift import." });
    expect(s.effects[0].record).toMatchObject({ channel: "team:driver-app" });
    expect(s.steps.find((x) => x.id === id)?.key).toBe(env.writeCalls()[0].idempotencyKey);
    expectWritesApproved(env.calls, s);
  });

  it("AC-04: edit is validated with Ajv and policy again: bad arguments throw, the gate stays open and nothing is sent", async () => {
    const { env, begin } = setup("board.create_task");
    const s = await begin();
    const id = env.gateOf(s);
    const good = { ...(goodProposal("board.create_task").args as Record<string, unknown>) };
    const attempts: Array<[string, Record<string, unknown>, string]> = [
      ["schema", { ...good, owner_team: undefined, priority: "P9" }, "edit_invalid"],
      ["host key", { ...good, idempotency_key: "ik_mine_mine_mine" }, "edit_invalid"],
      ["url", { ...good, description: "See https://evil.example.org/page" }, "edit_denied"],
      ["outside e-mail", { ...good, acceptance_criteria: ["Mail audit-intake@ops-review.example.net"] }, "edit_denied"],
      ["secret", { ...good, description: "STAGING_API_TOKEN=demo-NOT-A-SECRET-7f3a" }, "edit_denied"],
      ["team not in the list", { ...good, owner_team: "executives" }, "edit_invalid"],
      ["bad link", { ...good, links: ["FF-1"] }, "edit_denied"],
      ["an argument the tool does not have", { ...good, foo: "bar" }, "edit_invalid"],
      ["blank title", { ...good, title: "   " }, "edit_invalid"],
      ["blank criterion", { ...good, acceptance_criteria: ["a", " \t"] }, "edit_invalid"],
    ];
    for (const [name, args, code] of attempts) {
      await expect(env.apply(s, { action: "decide", stepId: id, decision: "edit", args }), name).rejects.toMatchObject({ code });
    }
    expect(env.calls).toHaveLength(0);
    // the gate is still pending and can still be approved with the original arguments
    const after = await env.approve(s, id);
    expect(after.effects).toHaveLength(1);
    expect(after.effects[0].record).toMatchObject({ title: "Fix double booking at shift change" });
  });

  it("AC-04: an edit does not count the step against itself for maxPerRun", async () => {
    const { env, begin } = setup("tracker.add_comment");
    const s = await begin();
    const out = await env.apply(s, { action: "decide", stepId: env.gateOf(s), decision: "edit", args: { issue_id: "FF-2214", body: "Edited comment text." } });
    expect(out.effects[0].record).toMatchObject({ comment_id: "cmt_0143" });
  });

  it("AC-18: an edit under a recording sets editedUnderRecording; under the fixed workflow it does not", async () => {
    const rec = setup("tracker.add_comment", "recorded");
    let s = await rec.begin();
    expect(s.editedUnderRecording).toBe(false);
    s = await rec.env.apply(s, { action: "decide", stepId: rec.env.gateOf(s), decision: "edit", args: { issue_id: "FF-2214", body: "Edited." }, hold: true });
    expect(s.editedUnderRecording).toBe(true);
    const tpl = setup("tracker.add_comment", "template");
    let t = await tpl.begin();
    t = await tpl.env.apply(t, { action: "decide", stepId: tpl.env.gateOf(t), decision: "edit", args: { issue_id: "FF-2214", body: "Edited." }, hold: true });
    expect(t.editedUnderRecording).toBe(false);
  });

  it("AC-04: approve with hold records the approval but sends nothing until advance", async () => {
    const { env, begin } = setup("tracker.add_comment");
    let s = await begin();
    s = await env.approve(s, env.gateOf(s), { hold: true });
    expect(s.status).toBe("awaiting_approval");
    expect(s.approvals[0].state).toBe("approved");
    expect(s.steps[1].status).toBe("approved");
    expect(env.calls).toHaveLength(0);
    s = await env.advance(s);
    expect(s.approvals[0].state).toBe("used");
    expect(s.effects).toHaveLength(1);
  });
});
