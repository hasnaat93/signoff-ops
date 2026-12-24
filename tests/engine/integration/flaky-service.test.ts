/** AC-10 and AC-07 through the fixed workflow: a flaky notify service retries with the same key and leaves one effect. */
import { describe, expect, it } from "vitest";
import { idempotencyKey } from "../../../src/domain/keys.ts";
import { expectWritesApproved } from "../../helpers/engine-env.ts";
import { startTriage, templateEnv } from "./helpers.ts";

const FLAKY = (failFirst: number) => ({ flaky: { tool: "notify.send_message", failFirst } });

describe("AC-10: a flaky Notify service, template run", () => {
  it("AC-10: two transient failures, then success: three attempts with the same key, delays 200 and 400 ms, one message", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env, FLAKY(2));
    const s1 = await env.approve(s0, env.gateOf(s0));
    // the task is not on the flaky tool: one call
    expect(env.writeCalls().map((c) => c.tool)).toEqual(["create_task"]);
    const noticeId = env.gateOf(s1);
    const done = await env.approve(s1, noticeId);
    const sends = env.writeCalls().filter((c) => c.tool === "send_message");
    expect(sends).toHaveLength(3);
    expect(new Set(sends.map((c) => c.idempotencyKey)).size).toBe(1);
    expect(sends[0].idempotencyKey).toBe(idempotencyKey(done.runId, noticeId, "notify", "send_message"));
    expect(env.delays).toEqual([200, 400]);
    expect(done.status).toBe("done");
    expect(done.effects.filter((e) => e.tool === "send_message")).toHaveLength(1);
    expect(done.effects.filter((e) => e.tool === "create_task")).toHaveLength(1);
    expect(done.steps.find((x) => x.id === noticeId)).toMatchObject({ status: "recorded", attempts: 3 });
    const sched = done.journal.filter((e) => e.type === "retry_scheduled");
    expect(sched).toHaveLength(2);
    expect(sched.every((e) => e.stepId === noticeId)).toBe(true);
    expect(done.flaky?.seen).toBe(3);
    expectWritesApproved(env.calls, done);
  });

  it("AC-10: three transient failures exhaust the retries, the run pauses as crashed, and Retry sends once more with the same key: one message", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env, FLAKY(3));
    const s1 = await env.approve(s0, env.gateOf(s0));
    const noticeId = env.gateOf(s1);
    const failed = await env.approve(s1, noticeId);
    expect(failed.status).toBe("crashed");
    expect(failed.crashedStepId).toBe(noticeId);
    expect(failed.steps.find((x) => x.id === noticeId)).toMatchObject({ status: "failed", attempts: 3, error: { retryable: true } });
    expect(failed.effects.filter((e) => e.tool === "send_message")).toHaveLength(0);
    const done = await env.apply(failed, { action: "retry" });
    expect(done.status).toBe("done");
    const sends = env.writeCalls().filter((c) => c.tool === "send_message");
    expect(sends).toHaveLength(4);
    expect(new Set(sends.map((c) => c.idempotencyKey)).size).toBe(1);
    expect(done.effects.filter((e) => e.tool === "send_message")).toHaveLength(1);
    expect(done.finish?.status).toBe("done");
    expectWritesApproved(env.calls, done);
  });

  it("AC-10: a run with no flaky tool makes one call per write and sleeps never", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env);
    const s1 = await env.approve(s0, env.gateOf(s0));
    await env.approve(s1, env.gateOf(s1));
    expect(env.writeCalls()).toHaveLength(2);
    expect(env.delays).toEqual([]);
  });

  it("AC-10: set_flaky mid-run changes only what happens next, and the count lives in the state, not in the host", async () => {
    const env = templateEnv();
    const s0 = await startTriage(env);
    const s1 = await env.approve(s0, env.gateOf(s0));
    const armed = await env.apply(s1, { action: "set_flaky", tool: "notify.send_message", failFirst: 1 });
    expect(armed.flaky).toMatchObject({ tool: "notify.send_message", failFirst: 1, seen: 0 });
    const done = await env.approve(armed, env.gateOf(armed));
    expect(done.status).toBe("done");
    expect(env.delays).toEqual([200]);
    expect(done.effects.filter((e) => e.tool === "send_message")).toHaveLength(1);
  });
});
