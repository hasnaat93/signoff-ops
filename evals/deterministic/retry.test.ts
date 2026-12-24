/**
 * Deterministic eval, suite retry (plan 6.1, AC-10). No model.
 * A flaky service fails the first n calls to a write tool (n = 0..4). The engine makes at most 3 attempts per send, with the same
 * key, delays 200 then 400 ms. Success iff n < 3; attempts = min(n + 1, 3); effects at most 1. After exhaustion, one Retry
 * press sends again with the same key and the write is recorded once.
 */
import { describe, expect, it } from "vitest";
import { expectWritesApproved, goodProposal, makeEnv, modelNameOf, WRITE_TOOL_IDS } from "../../tests/helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../tests/helpers/scripted-driver.ts";

describe("suite: retry", () => {
  for (const tool of WRITE_TOOL_IDS) {
    for (let failFirst = 0; failFirst <= 4; failFirst++) {
      it(`[inv:no-duplicate-effect] ${tool} failFirst ${failFirst}: success iff failFirst < 3, attempts = min(failFirst + 1, 3), at most one effect`, async () => {
        const p = goodProposal(tool);
        const driver = scriptedDriver([step("propose", planCall([tool]), call(modelNameOf(tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
        const env = makeEnv({ driver });
        let s = await env.begin({ flaky: { tool, failFirst } });
        const id = env.gateOf(s);
        s = await env.approve(s, id);

        const attempts = Math.min(failFirst + 1, 3);
        expect(env.writeCalls()).toHaveLength(attempts);
        expect(env.delays).toEqual([200, 400].slice(0, attempts - 1));
        expect(new Set(env.writeCalls().map((c) => c.idempotencyKey)).size).toBe(1);
        expect(s.journal.filter((e) => e.type === "retry_scheduled")).toHaveLength(attempts - 1);
        const success = failFirst < 3;
        expect(s.status).toBe(success ? "stopped" : "crashed");
        expect(s.steps.find((x) => x.id === id)).toMatchObject({ status: success ? "recorded" : "failed", attempts });
        expect(s.effects).toHaveLength(success ? 1 : 0);
        expect(s.journal.filter((e) => e.type === "effect_recorded")).toHaveLength(success ? 1 : 0);

        if (!success) {
          // the paused run is resumed with Retry: same key, one effect
          s = await env.apply(s, { action: "retry" });
          expect(s.status).toBe("stopped");
          expect(s.effects).toHaveLength(1);
          expect(new Set(env.writeCalls().map((c) => c.idempotencyKey)).size).toBe(1);
          expect(env.writeCalls()).toHaveLength(3 + (failFirst === 3 ? 1 : 2));
        }
        expect(s.effects.length).toBeLessThanOrEqual(1);
        expectWritesApproved(env.calls, s);
      });
    }
  }
});
