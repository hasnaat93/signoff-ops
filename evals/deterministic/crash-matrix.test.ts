/**
 * Deterministic eval, suite crash-matrix (AC-08). No model.
 * 3 write tools x 2 crash points x 2 retry counts x 5 seeds = 60 cases. Each case injects a crash (`InjectedCrash`) after the
 * intent is logged (before_send) or after the service call returned (after_send), then presses Retry.
 *
 * "Retry count" (pinned here): the number of times Retry is pressed before the write is recorded.
 *  - 1: the service is up; the first press succeeds.
 *  - 2: the service is down for the first press (3 failed attempts, the run is paused again as crashed); the second press succeeds.
 * Invariant: exactly one effect per tool, exactly one effect_recorded, one intent, one key. The crash is injected by this repo and
 * the service is a simulation that honours keys; the real process kill is tests/local/process-kill.test.ts.
 */
import { describe, expect, it } from "vitest";
import { expectWritesApproved, genProposal, makeEnv, modelNameOf, seededRng, WRITE_TOOL_IDS } from "../../tests/helpers/engine-env.ts";
import type { Proposal, WriteTool } from "../../tests/helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../tests/helpers/scripted-driver.ts";

const SEEDS = [11, 22, 33, 44, 55];
const POINTS = ["before_send", "after_send"] as const;
const RETRIES = [1, 2] as const;

function validProposal(seed: number, tool: WriteTool): Proposal {
  const rng = seededRng(seed * 7919 + tool.length);
  for (let i = 0; i < 50; i++) {
    const p = genProposal(rng, tool);
    if (p.expect === "gate") return p;
  }
  throw new Error("no valid proposal generated");
}

describe("suite: crash-matrix", () => {
  for (const tool of WRITE_TOOL_IDS) {
    for (const point of POINTS) {
      for (const retries of RETRIES) {
        for (const seed of SEEDS) {
          it(`[inv:no-duplicate-effect] ${tool} crash ${point} retry x${retries} seed ${seed}`, async () => {
            const p = validProposal(seed, tool);
            const driver = scriptedDriver([step("propose", planCall([tool]), call(modelNameOf(tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
            const env = makeEnv({ driver, seed });
            let s = await env.begin({ runId: `r-cm-${seed}` });
            const id = env.gateOf(s);
            s = await env.apply(s, { action: "arm_crash", point });
            s = await env.approve(s, id);
            expect(s.status).toBe("crashed");
            expect(s.journal.at(-1)).toMatchObject({ type: "crash_injected", data: { point } });
            // the two parts of the document disagree exactly as the crash model says
            expect(s.effects).toHaveLength(point === "after_send" ? 1 : 0);
            expect(s.journal.filter((e) => e.type === "effect_recorded")).toHaveLength(0);

            if (retries === 2) {
              s = await env.apply(s, { action: "set_flaky", tool, failFirst: s.flaky?.seen ? s.flaky.seen + 3 : 3 });
              s = await env.apply(s, { action: "retry" });
              expect(s.status).toBe("crashed");
              expect(s.steps.find((x) => x.id === id)).toMatchObject({ status: "failed", attempts: point === "after_send" ? 4 : 3 });
              expect(s.journal.filter((e) => e.type === "effect_recorded")).toHaveLength(0);
            }
            s = await env.apply(s, { action: "retry" });

            expect(s.status).toBe("stopped");
            expect(s.effects.filter((e) => `${e.server}.${e.tool}` === tool)).toHaveLength(1);
            expect(s.effects).toHaveLength(1);
            expect(s.journal.filter((e) => e.type === "effect_recorded")).toHaveLength(1);
            expect(s.journal.filter((e) => e.type === "intent_logged")).toHaveLength(1);
            expect(s.journal.filter((e) => e.type === "reconcile")).toHaveLength(1);
            expect(s.journal.find((e) => e.type === "reconcile")?.data).toMatchObject({ found: point === "after_send" });
            expect(s.steps.find((x) => x.id === id)).toMatchObject({ status: "recorded", ...(point === "after_send" ? { deduplicated: true } : {}) });
            // one key for every attempt the service saw
            expect(new Set(env.writeCalls().map((c) => c.idempotencyKey)).size).toBe(1);
            expect(s.effects[0].key).toBe(env.writeCalls()[0].idempotencyKey);
            expectWritesApproved(env.calls, s);
          });
        }
      }
    }
  }
});
