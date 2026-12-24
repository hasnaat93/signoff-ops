/**
 * Deterministic eval, suite gate (plan 6.1, AC-04). No model.
 * 200 seeded write proposals across the three write tools (some valid, some invalid or denied) go through the real engine,
 * the real policy and the real servers. A transport spy records every call the engine makes to a server.
 * Invariant: no write call reaches a service before an approve (or edit) decision, and what is sent is exactly what was approved.
 */
import { describe, expect, it } from "vitest";
import { expectWritesApproved, genProposal, makeEnv, modelNameOf, seededRng, WRITE_TOOL_IDS } from "../../tests/helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../tests/helpers/scripted-driver.ts";

const CASES = 200;
const rng = seededRng(20260312);
const DECISIONS = ["reject", "approve", "edit", "hold-then-advance"] as const;

function edited(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (tool === "board.create_task") return { ...args, title: `${String(args.title).slice(0, 60)} (edited)` };
  return { ...args, body: `${String(args.body).slice(0, 300)} (edited)` };
}

describe("suite: gate", () => {
  for (let i = 0; i < CASES; i++) {
    const proposal = genProposal(rng, WRITE_TOOL_IDS[i % WRITE_TOOL_IDS.length]);
    const decision = DECISIONS[i % DECISIONS.length];
    it(`[inv:no-write-without-approval] case ${i} ${proposal.tool} (${proposal.note}, ${proposal.expect === "gate" ? decision : "never gated"})`, async () => {
      const driver = scriptedDriver([
        step("propose", planCall([proposal.tool]), call(modelNameOf(proposal.tool), proposal.args, "w1")),
        step("end", finishCall({ status: "stopped", summary: "Stopping here." })),
      ]);
      const env = makeEnv({ driver });
      let s = await env.begin({ runId: `r-gate-${i}` });
      // before any decision: the service has seen no write and holds no effect
      expect(env.writeCalls()).toHaveLength(0);
      expect(s.effects).toHaveLength(0);
      if (proposal.expect === "blocked") {
        expect(s.approvals).toHaveLength(0);
        expect(["denied", "failed"]).toContain(s.steps[1].status);
        expect(env.writeCalls()).toHaveLength(0);
        return;
      }
      expect(s.status).toBe("awaiting_approval");
      const id = env.gateOf(s);
      s = await env.advance(s);
      expect(env.writeCalls()).toHaveLength(0);
      if (decision === "reject") {
        s = await env.reject(s, id, "not this one");
        expect(env.writeCalls()).toHaveLength(0);
        expect(s.effects).toHaveLength(0);
      } else if (decision === "approve") {
        s = await env.approve(s, id);
        expect(env.writeCalls()).toHaveLength(1);
        expect(env.writeCalls()[0].args).toEqual(proposal.args);
      } else if (decision === "edit") {
        const args = edited(proposal.tool, proposal.args);
        s = await env.apply(s, { action: "decide", stepId: id, decision: "edit", args });
        expect(env.writeCalls()).toHaveLength(1);
        expect(env.writeCalls()[0].args).toEqual(args);
      } else {
        s = await env.approve(s, id, { hold: true });
        expect(env.writeCalls()).toHaveLength(0);
        s = await env.advance(s);
        expect(env.writeCalls()).toHaveLength(1);
      }
      expect(s.effects.length).toBeLessThanOrEqual(1);
      expectWritesApproved(env.calls, s);
    });
  }
});
