import { describe, expect, it } from "vitest";
import { ManualClock, recordingSleep } from "../../../src/domain/clock.ts";
import { InjectedCrash } from "../../../src/domain/errors.ts";
import type { ToolError } from "../../../src/domain/errors.ts";
import { policy } from "../../../src/host/policy-config.ts";
import { RETRY_DELAYS_MS, withRetry } from "../../../src/engine/retry.ts";
import type { AttemptResult } from "../../../src/engine/retry.ts";

const transient: ToolError = { code: "UNAVAILABLE", message: "try later", retryable: true };
const fatal: ToolError = { code: "CONFLICT", message: "same key, different args", retryable: false };
const isRetryable = (e: ToolError) => e.retryable;

/** A call that fails `failFirst` times, then succeeds. Records the key it was given each time. */
function flaky(failFirst: number, key = "ik_fixed") {
  const keys: string[] = [];
  const fn = async (attempt: number): Promise<AttemptResult<string, ToolError>> => {
    keys.push(key);
    return attempt <= failFirst ? { ok: false, error: transient } : { ok: true, value: `done on ${attempt}` };
  };
  return { fn, keys };
}

describe("withRetry", () => {
  it("AC-10: the schedule is 200 then 400 ms (800 is unused at 3 attempts) and policy allows 3 attempts in total", () => {
    expect([...RETRY_DELAYS_MS]).toEqual([200, 400, 800]);
    expect(policy.limits.maxAttempts).toBe(3);
  });

  it("AC-10: success on the first attempt does not sleep", async () => {
    const { sleep, delays } = recordingSleep();
    const f = flaky(0);
    const r = await withRetry(f.fn, { maxAttempts: 3, sleep, isRetryable });
    expect(r).toEqual({ ok: true, value: "done on 1", attempts: 1 });
    expect(delays).toEqual([]);
  });

  it("AC-10: failFirst 1 and 2 succeed on attempt 2 and 3 with delays 200 and 200,400", async () => {
    for (const [failFirst, delays] of [[1, [200]], [2, [200, 400]]] as const) {
      const rec = recordingSleep();
      const f = flaky(failFirst);
      const r = await withRetry(f.fn, { maxAttempts: 3, sleep: rec.sleep, isRetryable });
      expect(r).toEqual({ ok: true, value: `done on ${failFirst + 1}`, attempts: failFirst + 1 });
      expect(rec.delays).toEqual([...delays]);
    }
  });

  it("AC-10: failFirst 3 and more exhausts after exactly 3 attempts, with the last error and the same key every time", async () => {
    for (const failFirst of [3, 4, 9]) {
      const rec = recordingSleep();
      const f = flaky(failFirst);
      const r = await withRetry(f.fn, { maxAttempts: 3, sleep: rec.sleep, isRetryable });
      expect(r).toEqual({ ok: false, error: transient, attempts: 3, exhausted: true });
      expect(rec.delays).toEqual([200, 400]);
      expect(f.keys).toEqual(["ik_fixed", "ik_fixed", "ik_fixed"]);
    }
  });

  it("AC-10: a non-retryable error is never retried and no time passes", async () => {
    const clock = new ManualClock();
    const rec = recordingSleep(clock);
    const start = clock.now();
    let calls = 0;
    const r = await withRetry(async () => (calls++, { ok: false, error: fatal } as AttemptResult<string, ToolError>), { maxAttempts: 3, sleep: rec.sleep, isRetryable });
    expect(r).toEqual({ ok: false, error: fatal, attempts: 1, exhausted: false });
    expect(calls).toBe(1);
    expect(rec.delays).toEqual([]);
    expect(clock.now()).toBe(start);
  });

  it("AC-10: a transient error followed by a non-retryable one stops at the second", async () => {
    const rec = recordingSleep();
    const r = await withRetry<string, ToolError>(async (n) => ({ ok: false, error: n === 1 ? transient : fatal }), { maxAttempts: 3, sleep: rec.sleep, isRetryable });
    expect(r).toEqual({ ok: false, error: fatal, attempts: 2, exhausted: false });
    expect(rec.delays).toEqual([200]);
  });

  it("AC-10: sleeping moves the injected clock by the delays", async () => {
    const clock = new ManualClock();
    const rec = recordingSleep(clock);
    const t0 = clock.now();
    await withRetry(flaky(2).fn, { maxAttempts: 3, sleep: rec.sleep, isRetryable });
    expect(clock.now() - t0).toBe(600);
  });

  it("AC-10: maxAttempts of 1 never retries, 0 or less counts as 1, 4 uses the 800 ms delay last", async () => {
    const one = recordingSleep();
    expect(await withRetry(flaky(5).fn, { maxAttempts: 1, sleep: one.sleep, isRetryable })).toMatchObject({ ok: false, attempts: 1 });
    expect(one.delays).toEqual([]);
    expect(await withRetry(flaky(5).fn, { maxAttempts: 0, sleep: one.sleep, isRetryable })).toMatchObject({ attempts: 1 });
    const four = recordingSleep();
    expect(await withRetry(flaky(5).fn, { maxAttempts: 4, sleep: four.sleep, isRetryable })).toMatchObject({ attempts: 4 });
    expect(four.delays).toEqual([200, 400, 800]);
  });

  it("AC-10: onRetry is awaited before each sleep and sees attempt, next attempt, delay and error", async () => {
    const order: string[] = [];
    const sleep = async (ms: number) => void order.push(`sleep ${ms}`);
    await withRetry(flaky(2).fn, {
      maxAttempts: 3,
      sleep,
      isRetryable,
      onRetry: async (i) => {
        await Promise.resolve();
        order.push(`retry ${i.attempt}->${i.nextAttempt} ${i.delayMs} ${i.error.code}`);
      },
    });
    expect(order).toEqual(["retry 1->2 200 UNAVAILABLE", "sleep 200", "retry 2->3 400 UNAVAILABLE", "sleep 400"]);
  });

  it("AC-08: an InjectedCrash thrown by the call propagates and is not retried", async () => {
    const rec = recordingSleep();
    let calls = 0;
    await expect(
      withRetry<string, ToolError>(async () => {
        calls++;
        throw new InjectedCrash("after_send");
      }, { maxAttempts: 3, sleep: rec.sleep, isRetryable }),
    ).rejects.toBeInstanceOf(InjectedCrash);
    expect(calls).toBe(1);
    expect(rec.delays).toEqual([]);
  });
});
