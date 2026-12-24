/**
 * AC-05 and AC-06 end to end through the fixed workflow: approve with hold, then tamper or let the clock run, then act.
 * Every `apply` runs on a fresh engine and a fresh host (see tests/helpers/engine-env.ts), as the API layer does.
 */
import { describe, expect, it } from "vitest";
import { idempotencyKey } from "../../../src/domain/keys.ts";
import { buildView } from "../../../src/engine/view.ts";
import { expectWritesApproved } from "../../helpers/engine-env.ts";
import { recordText, startTriage, templateEnv, writeSteps } from "./helpers.ts";

const TTL_MS = 600 * 1000;

describe("AC-05: hold, tamper, advance", () => {
  it("AC-05: the tampered task is not sent under the old approval; a new approval with a new hash is asked for", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env);
    const id = env.gateOf(s0);
    const held = await env.approve(s0, id, { hold: true });
    expect(held.approvals[0].state).toBe("approved");
    expect(held.status).toBe("awaiting_approval");
    expect(env.writeCalls()).toHaveLength(0);
    const approvedHash = held.approvals[0].hash;
    const original = held.steps.find((x) => x.id === id)!.args as { title: string };

    const tampered = await env.apply(held, { action: "tamper", stepId: id });
    expect((tampered.steps.find((x) => x.id === id)!.args as { title: string }).title).toBe(`${original.title} [changed]`);
    expect(env.writeCalls()).toHaveLength(0);

    const s = await env.advance(tampered);
    expect(env.writeCalls(), "nothing was sent with the changed arguments").toHaveLength(0);
    expect(s.effects).toHaveLength(0);
    expect(s.status).toBe("awaiting_approval");
    expect(s.approvals.map((a) => a.state)).toEqual(["void", "pending"]);
    expect(s.approvals[1].previousHash).toBe(approvedHash);
    expect(s.approvals[1].argsHash).not.toBe(held.approvals[0].argsHash);
    const types = s.journal.map((e) => e.type);
    expect(types.slice(-2)).toEqual(["approval_void", "approval_requested"]);
    const view = buildView(s, { nowMs: env.clock.now(), policy: env.policy });
    expect(view.gate?.approval).toMatchObject({ state: "pending" });
    expect(view.gate?.approval?.previousShortHash).toBeDefined();
    expect(view.gate?.approval?.previousShortHash).not.toBe(view.gate?.approval?.shortHash);

    // approving the new slip sends what the slip shows, and the notice follows from the stored (tampered) record
    const next = await env.approve(s, id);
    expect(env.writeCalls()).toHaveLength(1);
    expect(next.effects[0].record).toMatchObject({ title: `${original.title} [changed]` });
    expect(next.approvals.filter((a) => a.stepId === id).map((a) => a.state)).toEqual(["void", "used"]);
    const notice = writeSteps(next).find((x) => x.tool === "send_message")!;
    expect((notice.args as { body: string }).body).toContain("[changed]");
    const done = await env.approve(next, notice.id);
    expect(done.status).toBe("done");
    expect(done.effects).toHaveLength(2);
    expectWritesApproved(env.calls, done);
  });

  it("AC-05: a held approval with unchanged arguments is sent by advance, once", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env);
    const held = await env.approve(s0, env.gateOf(s0), { hold: true });
    const sent = await env.advance(held);
    expect(env.writeCalls()).toHaveLength(1);
    expect(sent.effects).toHaveLength(1);
    expect(sent.approvals[0].state).toBe("used");
  });
});

describe("AC-06: expiry and reissue", () => {
  it("AC-06: a held approval past the TTL expires on the next action, sends nothing, and 'Request approval again' keeps the key and the hash", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env);
    const id = env.gateOf(s0);
    const key = idempotencyKey(s0.runId, id, "board", "create_task");
    const held = await env.approve(s0, id, { hold: true });
    const hash = held.approvals[0].hash;
    env.clock.advance(TTL_MS + 1000);
    const late = await env.advance(held);
    expect(late.approvals[0].state).toBe("expired");
    expect(late.steps.find((x) => x.id === id)?.status).toBe("expired");
    expect(env.writeCalls()).toHaveLength(0);
    expect(late.effects).toHaveLength(0);
    const expiredView = buildView(late, { nowMs: env.clock.now(), policy: env.policy });
    expect(expiredView.gate).toMatchObject({ canApprove: false, canReissue: true });

    // deciding on an expired slip does not throw and does not send
    const still = await env.approve(late, id);
    expect(still.approvals[0].state).toBe("expired");
    expect(env.writeCalls()).toHaveLength(0);

    const again = await env.apply(late, { action: "reissue", stepId: id });
    const fresh = again.approvals.at(-1)!;
    expect(fresh).toMatchObject({ state: "pending", hash, previousHash: hash });
    expect(fresh.expiresAt).toBe(new Date(env.clock.now() + TTL_MS).toISOString());

    const done = await env.approve(again, id);
    expect(env.writeCalls()).toHaveLength(1);
    expect(env.writeCalls()[0].idempotencyKey).toBe(key);
    expect(done.effects).toHaveLength(1);
    expect(done.approvals.filter((a) => a.stepId === id).map((a) => a.state)).toEqual(["expired", "used"]);
    expect(done.steps.find((x) => x.id === id)?.key).toBe(key);
    expectWritesApproved(env.calls, done);
  });

  it("AC-06: a pending approval expires too, and the second gate gets its own fresh clock", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env);
    env.clock.advance(TTL_MS - 1);
    const ok = await env.approve(s0, env.gateOf(s0));
    expect(ok.effects).toHaveLength(1);
    // the notice gate opened just now, so a long think before the first gate does not use up its time
    const notice = ok.approvals.find((a) => a.state === "pending")!;
    expect(notice.expiresAt).toBe(new Date(env.clock.now() + TTL_MS).toISOString());
  });

  it("AC-06: a used approval never expires: after a crash past the TTL, retry still sends the same write once, with no new approval", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env);
    const id = env.gateOf(s0);
    const armed = await env.apply(s0, { action: "arm_crash", point: "after_send" });
    const crashed = await env.approve(armed, id);
    expect(crashed.status).toBe("crashed");
    expect(crashed.approvals[0].state).toBe("used");
    expect(crashed.effects).toHaveLength(1);
    env.clock.advance(TTL_MS * 3);
    const back = await env.apply(crashed, { action: "retry" });
    // the approval is still used (not expired), nothing new was requested for the task, and there is still one task
    expect(back.approvals[0].state).toBe("used");
    expect(back.approvals.filter((a) => a.stepId === id)).toHaveLength(1);
    expect(back.effects.filter((e) => e.tool === "create_task")).toHaveLength(1);
    expect(back.journal.find((e) => e.type === "effect_recorded" && JSON.stringify(e.data).includes('"deduplicated":true'))).toBeDefined();
    expect(new Set(env.writeCalls().filter((c) => c.tool === "create_task").map((c) => c.idempotencyKey)).size).toBe(1);
    // the notice gate that follows is new and has its own clock
    expect(back.status).toBe("awaiting_approval");
    const done = await env.approve(back, env.gateOf(back));
    expect(done.status).toBe("done");
    expect(done.effects.map((e) => e.tool)).toEqual(["create_task", "send_message"]);
    expect(recordText(done, "create_task")).toContain("BRD-0945");
  });
});
