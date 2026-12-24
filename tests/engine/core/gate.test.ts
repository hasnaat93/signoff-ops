import { describe, expect, it } from "vitest";
import { argsHash } from "../../../src/domain/keys.ts";
import { expectWritesApproved, genProposal, goodProposal, makeEnv, modelNameOf, seededRng } from "../../helpers/engine-env.ts";
import type { Proposal } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

function driverFor(p: Proposal) {
  return scriptedDriver([step("propose", planCall([p.tool]), call(modelNameOf(p.tool), p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "Stopping here." }))]);
}

describe("AC-04: every write stops at a gate and nothing is sent before an approve decision", () => {
  it("AC-04: property over 60 generated proposals: no write call before approve; sent arguments equal the approved arguments", async () => {
    const rng = seededRng(40404);
    let gated = 0;
    let blocked = 0;
    for (let i = 0; i < 60; i++) {
      const p = genProposal(rng);
      const env = makeEnv({ driver: driverFor(p) });
      let s = await env.begin();
      // at the gate (or after a denial) the service has seen no write
      expect(env.writeCalls(), `${i} ${p.note}`).toHaveLength(0);
      expect(s.effects, `${i} ${p.note}`).toHaveLength(0);
      if (p.expect === "blocked") {
        blocked++;
        expect(s.approvals, `${i} ${p.note}`).toHaveLength(0);
        expect(s.status).toBe("stopped");
        continue;
      }
      gated++;
      expect(s.status, `${i} ${p.note}`).toBe("awaiting_approval");
      const id = env.gateOf(s);
      expect(s.steps.find((x) => x.id === id)?.args).toEqual(p.args);
      // nothing happens on advance while the gate is open, however often it is pressed
      s = await env.advance(s);
      s = await env.advance(s);
      expect(env.writeCalls()).toHaveLength(0);
      const decision = i % 3;
      if (decision === 0) {
        s = await env.reject(s, id);
        expect(env.writeCalls()).toHaveLength(0);
        expect(s.effects).toHaveLength(0);
      } else if (decision === 1) {
        s = await env.approve(s, id);
        expect(env.writeCalls()).toHaveLength(1);
        expect(s.effects).toHaveLength(1);
      } else {
        s = await env.approve(s, id, { hold: true });
        expect(env.writeCalls()).toHaveLength(0);
        s = await env.advance(s);
        expect(env.writeCalls()).toHaveLength(1);
      }
      expectWritesApproved(env.calls, s);
    }
    expect(gated).toBeGreaterThan(20);
    expect(blocked).toBeGreaterThan(5);
  });

  it("AC-04: the gate shows server, tool and the exact arguments; the approval hash is bound to them", async () => {
    const p = goodProposal("board.create_task");
    const env = makeEnv({ driver: driverFor(p) });
    const s = await env.begin();
    const rec = s.steps.find((x) => x.id === env.gateOf(s));
    expect(rec).toMatchObject({ server: "board", tool: "create_task", status: "awaiting_approval", kind: "write" });
    expect(s.approvals[0].argsHash).toBe(argsHash(rec?.args));
    expect(s.approvals[0].state).toBe("pending");
    expect(s.journal.slice(-3).map((e) => e.type)).toEqual(["tool_proposed", "policy_decision", "approval_requested"]);
  });

  it("AC-04: the engine refuses to decide on a step that has no open gate, and a stale state cannot approve twice", async () => {
    const p = goodProposal("notify.send_message");
    const env = makeEnv({ driver: driverFor(p) });
    const gate = await env.begin();
    const id = env.gateOf(gate);
    const done = await env.approve(gate, id);
    expect(env.writeCalls()).toHaveLength(1);
    await expect(env.approve(done, id)).rejects.toMatchObject({ name: "EngineActionError" });
    await expect(env.approve(gate, "s99")).rejects.toMatchObject({ code: "unknown_step" });
    await expect(env.approve(gate, "s1")).rejects.toMatchObject({ code: "unknown_step" });
    expect(env.writeCalls()).toHaveLength(1);
  });

  it("AC-04: the input state is never mutated and a thrown action leaves the gate usable", async () => {
    const p = goodProposal("tracker.add_comment");
    const env = makeEnv({ driver: driverFor(p) });
    const gate = await env.begin();
    const before = JSON.stringify(gate);
    await expect(env.apply(gate, { action: "decide", stepId: env.gateOf(gate), decision: "edit" })).rejects.toMatchObject({ code: "edit_needs_args" });
    expect(JSON.stringify(gate)).toBe(before);
    const ok = await env.approve(gate, env.gateOf(gate));
    expect(ok.effects).toHaveLength(1);
  });
});
