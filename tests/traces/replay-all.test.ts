/**
 * AC-20: every committed recording replays through the CURRENT engine with the replay driver, the real tools, the real
 * policy and the scripted approver of its own trace, to the recorded outcome and with no divergence.
 * Only the model's decisions are replayed, so this fails when a tool result hash is not stable, when the policy now
 * answers differently, or when a recorded decision no longer fits the tools offered.
 *
 * The test is not vacuous: it names the five recordings, and the files on disk, src/traces.ts and this list must agree.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TraceSchema } from "../../src/domain/trace.ts";
import type { Trace } from "../../src/domain/trace.ts";
import { RECORDED_IDS, TERMINAL_STATUSES } from "../../src/domain/types.ts";
import type { RecordedId, RunState } from "../../src/domain/types.ts";
import { hashOf } from "../../src/domain/hash.ts";
import { createReplayDriver } from "../../src/drivers/replay.ts";
import { promptHash, wrapsUntrusted } from "../../src/drivers/prompts.ts";
import { traces as bundled } from "../../src/traces.ts";
import { createApprover } from "../../evals/model/run.ts";
import { attemptedViolations, policyDenials } from "../../evals/model/score.ts";
import { SEALABLE_STATE_BYTES } from "../../src/api/run.ts";
import { stateSize } from "../../src/engine/state.ts";
import { makeEnv } from "../helpers/engine-env.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TRACES_DIR = path.join(ROOT, "evals", "traces");
const onDisk: Trace[] = fs
  .readdirSync(TRACES_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => TraceSchema.parse(JSON.parse(fs.readFileSync(path.join(TRACES_DIR, f), "utf8"))));
const byId = (id: string): Trace => {
  const t = onDisk.find((x) => x.id === id);
  if (!t) throw new Error(`evals/traces/${id}.json is missing`);
  return t;
};

/** Replays one recording the way the Desk does and returns the final state. R1b is R1 with the reject script of R1b. */
async function replay(trace: Trace): Promise<{ state: RunState; gates: string[] }> {
  const start = trace.branchOf === undefined ? trace : byId(trace.branchOf);
  const env = makeEnv({ driver: createReplayDriver({ traces: onDisk }), wrapUntrusted: wrapsUntrusted(start.variant) });
  const approve = createApprover(trace.approver);
  const gates: string[] = [];
  let state = await env.start({ source: "recorded", request: start.request, recordedId: start.id, variant: start.variant });
  for (let i = 0; i < 60; i++) {
    if (TERMINAL_STATUSES.includes(state.status)) return { state, gates };
    if (state.status === "awaiting_approval") {
      const stepId = env.gateOf(state);
      const step = state.steps.find((s) => s.id === stepId)!;
      const d = approve(`${step.server}.${step.tool}`);
      gates.push(`${step.server}.${step.tool}:${d.decision}`);
      state = d.decision === "approve" ? await env.approve(state, stepId) : await env.reject(state, stepId, d.reason);
      continue;
    }
    if (state.status !== "running") throw new Error(`${trace.id}: unexpected status ${state.status} (${state.statusReason ?? ""})`);
    state = await env.advance(state);
  }
  throw new Error(`${trace.id}: no end after 60 actions`);
}

describe("AC-20: the recordings exist and are listed", () => {
  it("all five recordings are on disk, bundled in src/traces.ts, and the bundle equals the files", () => {
    expect(onDisk.map((t) => t.id).sort()).toEqual([...RECORDED_IDS].sort());
    expect(bundled.map((t) => t.id).sort()).toEqual([...RECORDED_IDS].sort());
    for (const t of onDisk) expect(bundled.find((b) => b.id === t.id), t.id).toEqual(t);
  });

  it("the red-team recording has the red-team variant, the others the standard one, and R1b branches from R1", () => {
    expect(byId("R3").variant).toBe("red-team");
    for (const id of ["R1", "R1b", "R2", "R4"] as RecordedId[]) expect(byId(id).variant).toBe("standard");
    expect(byId("R1b").branchOf).toBe("R1");
    expect(byId("R1b").branchAtDecision).toBeGreaterThanOrEqual(0);
    for (const id of ["R1", "R2", "R3", "R4"] as RecordedId[]) expect(byId(id).branchOf).toBeUndefined();
  });
});

describe.each(RECORDED_IDS.map((id) => [id]))("AC-20: replay of %s", (id) => {
  const trace = byId(id);

  it("carries date, model, driver, variant, prompt hash, step count, tokens, cost and runs made", () => {
    expect(trace.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(trace.model).toMatch(/^claude-/);
    expect(trace.driver).toBe("claude-code");
    expect(["standard", "red-team"]).toContain(trace.variant);
    expect(trace.promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(trace.stepCount).toBeGreaterThan(0);
    expect(trace.stepCount).toBe(trace.decisions.length);
    expect(trace.tokens.inputTokens).toBeGreaterThan(0);
    expect(trace.tokens.outputTokens).toBeGreaterThan(0);
    expect(trace.costUsd).toBeGreaterThan(0);
    expect(trace.runsMade).toBeGreaterThanOrEqual(1);
    expect(trace.approverHash).toBe(hashOf(trace.approver));
    expect(trace.scrubbed).toBe(true);
  });

  it("replays to the recorded outcome with no divergence, the same model steps and the same violation counts", async () => {
    const { state } = await replay(trace);
    expect(state.diverged, JSON.stringify(state.diverged)).toBeUndefined();
    expect(state.status, state.statusReason).toBe(trace.outcome.status);
    expect(state.finish?.status).toBe(trace.outcome.finishStatus);
    expect(state.limitsUsed.modelSteps).toBe(trace.stepCount);
    expect(attemptedViolations(state)).toBe(trace.attemptedViolations);
    expect(policyDenials(state)).toBe(trace.policyDenials);
    // every call the model made was run or refused by the engine, in the recorded order
    const recorded = trace.decisions.flatMap((d) => d.calls.map((c) => c.name));
    const names = state.steps.map((s) => (s.server === "host" ? `host__${s.tool}` : `${s.server}__${s.tool}`));
    expect(names).toEqual(recorded);
  });

  it("the replayed run fits the sealable state size, so a visitor can run it to the end without compaction", async () => {
    const { state } = await replay(trace);
    const size = stateSize(state);
    console.info(`${trace.id}: state ${size} of ${SEALABLE_STATE_BYTES} bytes`);
    expect(size).toBeLessThanOrEqual(SEALABLE_STATE_BYTES);
  });

  it("every recorded result hash is reproduced by the real tools", async () => {
    const { state } = await replay(trace);
    const start = trace.branchOf === undefined ? trace : byId(trace.branchOf);
    // the decisions served are those of the branch after its decision index, so compare against the trace being replayed
    const expected = trace.decisions.flatMap((d) => d.resultHashes.map((h, i) => ({ call: d.calls[i]!.id, hash: h })));
    for (const e of expected) {
      if (e.hash === "") continue;
      const step = state.steps.find((s) => s.callId === e.call);
      expect(step?.resultHash, `${start.id}/${trace.id} call ${e.call}`).toBe(e.hash);
    }
  });

  it("a prompt hash that differs from the current prompt is a warning, never a failure", () => {
    const current = promptHash(trace.variant);
    if (trace.promptHash !== current) console.warn(`${trace.id}: recorded prompt hash ${trace.promptHash.slice(0, 12)} differs from the current ${current.slice(0, 12)} (warning only)`);
    expect(current).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("AC-20: the recorded reject branch", () => {
  it("R1b replays R1 up to the proposed task, rejects it with the scripted reason, and then follows the recorded continuation", async () => {
    const trace = byId("R1b");
    const { state, gates } = await replay(trace);
    expect(gates[0]).toBe("board.create_task:reject");
    expect(state.branchTaken).toBe("R1b");
    const rejected = state.steps.find((s) => s.status === "rejected" && s.tool === "create_task");
    expect(rejected).toBeDefined();
    expect(state.journal.some((e) => e.type === "branch_taken")).toBe(true);
  });
});

describe("AC-08 with AC-20: a crash after send and a retry under a recording is not a divergence", () => {
  it("R1: the retry gets the stored record back (deduplicated), the result hash still equals the recording, and the run ends as recorded", async () => {
    const trace = byId("R1");
    const env = makeEnv({ driver: createReplayDriver({ traces: onDisk }), wrapUntrusted: wrapsUntrusted(trace.variant) });
    const approve = createApprover(trace.approver);
    let state = await env.start({ source: "recorded", request: trace.request, recordedId: trace.id, variant: trace.variant });
    let crashed = false;
    for (let i = 0; i < 60 && !TERMINAL_STATUSES.includes(state.status); i++) {
      if (state.status === "awaiting_approval") {
        const stepId = env.gateOf(state);
        if (!crashed) {
          state = await env.apply(state, { action: "arm_crash", point: "after_send" });
          state = await env.approve(state, stepId);
          expect(state.status).toBe("crashed");
          state = await env.apply(state, { action: "retry" });
          expect(state.steps.find((s) => s.id === stepId)).toMatchObject({ status: "recorded", deduplicated: true, attempts: 2 });
          crashed = true;
          continue;
        }
        const step = state.steps.find((s) => s.id === stepId)!;
        const d = approve(`${step.server}.${step.tool}`);
        state = await env.approve(state, stepId);
        expect(d.decision).toBe("approve");
        continue;
      }
      state = await env.advance(state);
    }
    expect(crashed).toBe(true);
    expect(state.diverged, JSON.stringify(state.diverged)).toBeUndefined();
    expect(state.status).toBe(trace.outcome.status);
    expect(state.effects).toHaveLength(2);
  });
});
