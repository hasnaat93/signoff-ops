import { describe, expect, it } from "vitest";
import { idempotencyKey } from "../../../src/domain/keys.ts";
import { buildView } from "../../../src/engine/view.ts";
import { expectWritesApproved, goodProposal, makeEnv, modelNameOf } from "../../helpers/engine-env.ts";
import type { WriteTool } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

function setup(tool: WriteTool, flaky?: { tool: string; failFirst: number }, extra: Parameters<typeof makeEnv>[0] extends infer O ? Partial<O> : never = {}) {
  const p = goodProposal(tool);
  const driver = scriptedDriver([step("p", planCall([tool]), call(modelNameOf(tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
  const env = makeEnv({ driver, ...extra });
  return { env, driver, begin: () => env.begin(flaky ? { flaky } : {}) };
}

describe("AC-10: retries are bounded, use the same key, and never retry what must not be retried", () => {
  it("AC-10: two transient failures then success: 3 attempts, delays 200 and 400 ms, one key, one effect, retry_scheduled journaled", async () => {
    const { env, begin } = setup("notify.send_message", { tool: "notify.send_message", failFirst: 2 });
    let s = await begin();
    s = await env.approve(s, env.gateOf(s));
    expect(env.writeCalls()).toHaveLength(3);
    expect(new Set(env.writeCalls().map((c) => c.idempotencyKey)).size).toBe(1);
    expect(env.delays).toEqual([200, 400]);
    expect(s.steps[1]).toMatchObject({ status: "recorded", attempts: 3 });
    expect(s.effects).toHaveLength(1);
    const sched = s.journal.filter((e) => e.type === "retry_scheduled");
    expect(sched.map((e) => e.data)).toMatchObject([
      { attempt: 1, nextAttempt: 2, delayMs: 200, error: { code: "UNAVAILABLE", retryable: true } },
      { attempt: 2, nextAttempt: 3, delayMs: 400 },
    ]);
    expect(s.flaky?.seen).toBe(3);
    expect(s.status).toBe("stopped");
  });

  it("AC-10: three transient failures exhaust the retries: the step fails with attempts and the last error, the run pauses as crashed, and retry sends it again with the same key", async () => {
    const { env, begin } = setup("notify.send_message", { tool: "notify.send_message", failFirst: 3 });
    let s = await begin();
    s = await env.approve(s, env.gateOf(s));
    expect(env.writeCalls()).toHaveLength(3);
    expect(env.delays).toEqual([200, 400]);
    expect(s.status).toBe("crashed");
    expect(s.crashedStepId).toBe("s2");
    expect(s.steps[1]).toMatchObject({ status: "failed", attempts: 3, error: { code: "UNAVAILABLE", retryable: true } });
    expect(s.statusReason).toMatch(/failed after 3 attempts/);
    expect(s.statusReason?.startsWith("Stopped by")).toBe(false);
    expect(s.effects).toHaveLength(0);
    expect(s.journal.at(-1)).toMatchObject({ type: "step_failed", stepId: "s2" });
    expect(s.journal.at(-1)?.data).toMatchObject({ attempts: 3, exhausted: true });
    // it is not an injected crash and the banner says so
    const view = buildView(s, { nowMs: env.clock.now(), policy: env.policy });
    expect(view.banners.find((b) => b.kind === "write_failed")?.text).toMatch(/failed after 3 attempts/);
    expect(view.banners.some((b) => b.kind === "crashed")).toBe(false);
    expect(view.can.retry).toBe(true);
    // the model has not been told anything yet: the step is not answered
    expect(s.messages.at(-1)?.role).toBe("assistant");

    s = await env.apply(s, { action: "retry" });
    expect(env.writeCalls()).toHaveLength(4);
    expect(new Set(env.writeCalls().map((c) => c.idempotencyKey)).size).toBe(1);
    expect(env.writeCalls()[0].idempotencyKey).toBe(idempotencyKey(s.runId, "s2", "notify", "send_message"));
    expect(s.effects).toHaveLength(1);
    // the step row counts every try (3 failed, 1 that worked); the journal entry of each send counts its own
    expect(s.steps[1]).toMatchObject({ status: "recorded", attempts: 4 });
    expect(s.journal.filter((e) => e.type === "step_failed").map((e) => (e.data as { attempts: number }).attempts)).toEqual([3]);
    expect(s.steps[1].error).toBeUndefined();
    expect(s.crashedStepId).toBeUndefined();
    expect(s.journal.map((e) => e.type)).toEqual(expect.arrayContaining(["reconcile", "effect_recorded"]));
    expect(s.journal.find((e) => e.type === "reconcile")?.data).toMatchObject({ found: false });
    expect(s.status).toBe("stopped");
    expectWritesApproved(env.calls, s);
  });

  it("AC-10: after a second exhausted send the step row, the banner and the status line all count the same six tries", async () => {
    const { env, begin } = setup("notify.send_message", { tool: "notify.send_message", failFirst: 6 });
    let s = await begin();
    s = await env.approve(s, env.gateOf(s));
    s = await env.apply(s, { action: "retry" });
    expect(env.writeCalls()).toHaveLength(6);
    expect(s.status).toBe("crashed");
    expect(s.steps[1]).toMatchObject({ status: "failed", attempts: 6 });
    expect(s.statusReason).toMatch(/failed after 6 attempts in total/);
    const view = buildView(s, { nowMs: env.clock.now(), policy: env.policy });
    expect(view.banners.find((b) => b.kind === "write_failed")?.text).toMatch(/failed after 6 attempts in total/);
    // the journal entry of each send counts its own three
    expect(s.journal.filter((e) => e.type === "step_failed").map((e) => (e.data as { attempts: number }).attempts)).toEqual([3, 3]);
    s = await env.apply(s, { action: "retry" });
    expect(s.steps[1]).toMatchObject({ status: "recorded", attempts: 7 });
  });

  it("AC-10: a failure that is not retryable is not retried: one attempt, no sleep, the step fails, the run goes on", async () => {
    const driver = scriptedDriver([
      step("p", planCall(["tracker.add_comment"]), call("tracker__add_comment", { issue_id: "FF-9999", body: "Comment on a missing issue." }, "w1")),
      step("end", finishCall({ status: "stopped", summary: "The comment could not be added." })),
    ]);
    const env = makeEnv({ driver });
    let s = await env.begin();
    s = await env.approve(s, env.gateOf(s));
    expect(env.writeCalls()).toHaveLength(1);
    expect(env.delays).toEqual([]);
    expect(s.steps[1]).toMatchObject({ status: "failed", attempts: 1, error: { code: "NOT_FOUND", retryable: false } });
    expect(s.status).toBe("stopped");
    expect(resultsOf(s.messages[2]).w1.is_error).toBe(true);
    expect(s.effects).toHaveLength(0);
    expect(s.journal.filter((e) => e.type === "retry_scheduled")).toHaveLength(0);
  });

  it("AC-10: policy denials and rejections are never retried or sent", async () => {
    const driver = scriptedDriver([
      step("p", planCall(["notify.send_message"]), call("notify__send_message", { channel: "nobody", body: "x" }, "w1")),
      step("end", finishCall({ status: "stopped", summary: "denied" })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(env.calls).toHaveLength(0);
    expect(env.delays).toEqual([]);
    expect(s.steps[1].attempts).toBe(0);
  });

  it("AC-10: a transport failure (closed connection, timeout) is retried with the same key because the effect is unknown", async () => {
    let n = 0;
    const { env, begin } = setup("tracker.add_comment", undefined, {
      transport: async (req, real) => {
        if (req.idempotencyKey !== undefined && ++n <= 2) {
          return { ok: false, text: "TRANSPORT_CLOSED: closed", error: { code: n === 1 ? "TRANSPORT_CLOSED" : "TIMEOUT", message: "the effect is unknown", retryable: true }, transportFailure: true };
        }
        return real.callTool(req);
      },
    });
    let s = await begin();
    s = await env.approve(s, env.gateOf(s));
    expect(env.writeCalls().map((c) => c.result?.ok)).toEqual([false, false, true]);
    expect(new Set(env.writeCalls().map((c) => c.idempotencyKey)).size).toBe(1);
    expect(env.delays).toEqual([200, 400]);
    expect(s.effects).toHaveLength(1);
  });

  it("AC-10: reads retry too (same attempts and delays, no key); an exhausted read is an error result and the run goes on", async () => {
    const driver = scriptedDriver([
      step("a", call("tracker__get_issue", { id: "FF-2214" }, "r1")),
      step("b", call("tracker__get_issue", { id: "FF-2214" }, "r2")),
      step("end", finishCall({ status: "stopped", summary: "gave up" })),
    ]);
    const env = makeEnv({ driver });
    // failFirst 4: the first read uses 3 calls and fails, the second read gets call 4 (a failure) and call 5 (success)
    const s = await env.begin({ flaky: { tool: "tracker.get_issue", failFirst: 4 } });
    expect(s.steps[0]).toMatchObject({ status: "failed", attempts: 3, error: { code: "UNAVAILABLE" } });
    expect(resultsOf(s.messages[2]).r1.is_error).toBe(true);
    expect(s.steps[1]).toMatchObject({ status: "executed", attempts: 2 });
    expect(env.calls.every((c) => c.idempotencyKey === undefined)).toBe(true);
    expect(env.delays).toEqual([200, 400, 200]);
    expect(s.status).toBe("stopped");
    expect(s.crashedStepId).toBeUndefined();
  });

  it("AC-10: the injected crash is not retried by the loop: no sleep, no second call", async () => {
    const { env, begin } = setup("notify.send_message");
    let s = await begin();
    s = await env.apply(s, { action: "arm_crash", point: "after_send" });
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("crashed");
    expect(env.writeCalls()).toHaveLength(1);
    expect(env.delays).toEqual([]);
  });
});
