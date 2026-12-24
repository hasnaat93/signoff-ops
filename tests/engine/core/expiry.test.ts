import { describe, expect, it } from "vitest";
import { idempotencyKey } from "../../../src/domain/keys.ts";
import { buildView } from "../../../src/engine/view.ts";
import { expectWritesApproved, goodProposal, makeEnv, modelNameOf } from "../../helpers/engine-env.ts";
import type { WriteTool } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const TTL_MS = 600 * 1000;

function setup(tool: WriteTool = "notify.send_message") {
  const p = goodProposal(tool);
  const driver = scriptedDriver([step("propose", planCall([tool]), call(modelNameOf(tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
  return makeEnv({ driver });
}

describe("AC-06: approval lifetime", () => {
  it("AC-06: a pending approval expires at the TTL, not before; deciding on an expired slip sends nothing and shows EXPIRED", async () => {
    const env = setup();
    const s0 = await env.begin();
    const id = env.gateOf(s0);
    expect(s0.approvals[0].expiresAt).toBe(new Date(env.clock.now() + TTL_MS).toISOString());
    env.clock.advance(TTL_MS - 1);
    // one millisecond before expiry the approval is still good
    const still = await env.apply(s0, { action: "decide", stepId: id, decision: "approve", hold: true });
    expect(still.approvals[0].state).toBe("approved");
    // the held, approved-but-unsent approval expires too
    env.clock.advance(1);
    const late = await env.advance(still);
    expect(late.approvals[0].state).toBe("expired");
    expect(late.steps[1].status).toBe("expired");
    expect(late.status).toBe("awaiting_approval");
    expect(env.calls).toHaveLength(0);

    const expiredPending = await env.apply(s0, { action: "decide", stepId: id, decision: "approve" });
    expect(expiredPending.approvals[0].state).toBe("expired");
    expect(env.calls).toHaveLength(0);
    expect(expiredPending.effects).toHaveLength(0);
    const view = buildView(expiredPending, { nowMs: env.clock.now(), policy: env.policy });
    expect(view.gate).toMatchObject({ canApprove: false, canReject: false, canReissue: true });
    expect(view.gate?.approval?.state).toBe("expired");
  });

  it("AC-06: expiry is applied on every action, so the saved state says expired even for an unrelated action", async () => {
    const env = setup();
    const s0 = await env.begin();
    env.clock.advance(TTL_MS + 5000);
    const s1 = await env.apply(s0, { action: "arm_crash", point: "after_send" });
    expect(s1.approvals[0].state).toBe("expired");
    expect(s1.steps[1].status).toBe("expired");
    expect(s1.armedCrash).toBe("after_send");
  });

  it("AC-06: 'Request approval again' keeps the step and the key; after a plain expiry the hash is unchanged and expiresAt is new", async () => {
    const env = setup();
    const s0 = await env.begin();
    const id = env.gateOf(s0);
    const first = s0.approvals[0];
    // not before the expiry
    await expect(env.apply(s0, { action: "reissue", stepId: id })).rejects.toMatchObject({ code: "not_reissuable" });
    env.clock.advance(TTL_MS + 1);
    const expired = await env.advance(s0);
    expect(expired.approvals[0].state).toBe("expired");
    const again = await env.apply(expired, { action: "reissue", stepId: id });
    const [old, fresh] = again.approvals;
    expect(old.state).toBe("expired");
    expect(fresh).toMatchObject({ state: "pending", stepId: id, hash: first.hash, previousHash: first.hash });
    expect(fresh.expiresAt).toBe(new Date(env.clock.now() + TTL_MS).toISOString());
    expect(fresh.expiresAt).not.toBe(first.expiresAt);
    expect(again.steps[1].status).toBe("awaiting_approval");
    expect(again.journal.at(-1)).toMatchObject({ type: "approval_reissued", stepId: id });
    const done = await env.approve(again, id);
    expect(env.writeCalls()[0].idempotencyKey).toBe(idempotencyKey(done.runId, id, "notify", "send_message"));
    expect(done.approvals.map((a) => a.state)).toEqual(["expired", "used"]);
    expectWritesApproved(env.calls, done);
  });

  it("AC-06: a used approval never expires and is never re-checked against the clock; a retry of the same hash and key is not a second use", async () => {
    for (const point of ["before_send", "after_send"] as const) {
      const env = setup("board.create_task");
      let s = await env.begin();
      s = await env.apply(s, { action: "arm_crash", point });
      s = await env.approve(s, env.gateOf(s));
      expect(s.status).toBe("crashed");
      expect(s.approvals[0].state).toBe("used");
      // an hour later (six times the TTL) the retry still goes through
      env.clock.advance(6 * TTL_MS);
      s = await env.apply(s, { action: "retry" });
      expect(s.approvals[0].state).toBe("used");
      expect(s.effects).toHaveLength(1);
      expect(s.limitsUsed.writes).toBe(1);
      expect(s.journal.filter((e) => e.type === "intent_logged")).toHaveLength(1);
      expect(s.approvals).toHaveLength(1);
      expectWritesApproved(env.calls, s);
    }
  });

  it("AC-06: a different action needs its own approval", async () => {
    const task = goodProposal("board.create_task");
    const msg = goodProposal("notify.send_message");
    const driver = scriptedDriver([
      step("a", planCall(["board.create_task", "notify.send_message"]), call("board__create_task", task.args, "w1")),
      step("b", call("notify__send_message", msg.args, "w2")),
      step("end", finishCall({ status: "stopped", summary: "ok" })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("awaiting_approval");
    expect(s.approvals).toHaveLength(2);
    expect(s.approvals[1]).toMatchObject({ state: "pending", stepId: "s3" });
    expect(s.approvals[0].hash).not.toBe(s.approvals[1].hash);
    expect(env.writeCalls()).toHaveLength(1);
  });
});
