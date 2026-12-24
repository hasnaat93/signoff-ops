import { describe, expect, it } from "vitest";
import { MAX_JOURNAL_ENTRIES } from "../../../src/domain/api.ts";
import { ManualClock } from "../../../src/domain/clock.ts";
import type { RunState } from "../../../src/domain/types.ts";
import { policy as realPolicy } from "../../../src/host/policy-config.ts";
import type { Policy } from "../../../src/host/policy-config.ts";
import { makeEntry } from "../../../src/engine/journal.ts";
import { buildView } from "../../../src/engine/view.ts";
import { goodProposal, makeEnv, modelNameOf } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const read = (id = "FF-2214") => call("tracker__get_issue", { id });

/** A valid copy of the state with extra journal entries (a real chain, built with makeEntry). */
function padJournal(s: RunState, to: number, clock = new ManualClock()): RunState {
  const out = structuredClone(s);
  while (out.journal.length < to) out.journal.push(makeEntry(out.journal, clock, { type: "model_step", data: { note: "padding", index: out.journal.length } }));
  return out;
}

describe("AC-10: every limit ends the run with its own named status, never a hang", () => {
  it("AC-10: limit_steps: 12 model steps are allowed, the 13th is refused", async () => {
    const driver = scriptedDriver(Array.from({ length: 14 }, () => step("again", read())));
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("limit_steps");
    expect(s.limitsUsed.modelSteps).toBe(12);
    expect(driver.contexts).toHaveLength(12);
    expect(s.statusReason).toMatch(/12 of its model steps/);
    expect(s.journal.at(-1)).toMatchObject({ type: "run_finished", data: { status: "limit_steps" } });
    await expect(env.advance(s)).rejects.toMatchObject({ code: "run_ended" });
  });

  it("AC-10: limit_tools: 25 tool calls; but a run that spent its last call can still finish", async () => {
    const five = () => step("five", read(), read(), read(), read(), read());
    const driver = scriptedDriver([five(), five(), five(), five(), five(), step("finish", finishCall({ summary: "Read a lot.", evidence: ["FF-2214"] }))]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.limitsUsed).toMatchObject({ toolCalls: 25, reads: 25 });
    expect(s.status).toBe("done");

    const more = scriptedDriver([five(), five(), five(), five(), five(), step("one more", read()), step("never", finishCall())]);
    const env2 = makeEnv({ driver: more });
    const t = await env2.begin();
    expect(t.status).toBe("limit_tools");
    expect(t.statusReason).toMatch(/25 of its tool calls/);
    expect(env2.calls).toHaveLength(25);
  });

  it("AC-10: limit_writes (a cloned policy with maxWrites 1, since the shipped policy cannot reach 4 writes with maxPerRun 1 on three tools)", async () => {
    const clone: Policy = { ...realPolicy, limits: { ...realPolicy.limits, maxWrites: 1 }, tools: { ...realPolicy.tools, "tracker.add_comment": { ...realPolicy.tools["tracker.add_comment"], maxPerRun: 3 } } };
    const p = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([step("a", planCall([p.tool]), call("tracker__add_comment", p.args, "w1")), step("b", read()), step("never", finishCall())]);
    const env = makeEnv({ driver, policy: clone });
    let s = await env.begin();
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("limit_writes");
    expect(s.limitsUsed.writes).toBe(1);
    expect(s.effects).toHaveLength(1);
    expect(s.steps.at(-1)).toMatchObject({ status: "not_executed" });
    expect(s.statusReason).toMatch(/writes/);
  });

  it("AC-10: the shipped policy allows at most one of each write tool, so a fourth write cannot be proposed", async () => {
    expect(realPolicy.limits.maxWrites).toBe(4);
    const writes = Object.entries(realPolicy.tools).filter(([, t]) => t.class === "write");
    expect(writes.reduce((n, [, t]) => n + (t.maxPerRun ?? Infinity), 0)).toBe(3);
  });

  it("AC-10: limit_time stops mid-turn, answers the rest 'not executed', and the run resumes with advance", async () => {
    const clock = new ManualClock();
    const driver = scriptedDriver([
      () => {
        clock.advance(9000); // more than the 8 s budget of a model-free driver
        return step("slow", read("FF-2214"), read("FF-2150"));
      },
      step("after resume", read("FF-2214")),
      step("end", finishCall({ summary: "ok", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver, clock });
    let s = await env.begin();
    expect(s.status).toBe("limit_time");
    expect(s.statusReason).toMatch(/Advance again/);
    expect(s.steps.map((x) => x.status)).toEqual(["not_executed", "not_executed"]);
    expect(env.calls).toHaveLength(0);
    // the turn is closed: the model is told, the state is valid, nothing is waiting
    expect(resultsOf(s.messages[2])).toMatchObject({ [Object.keys(resultsOf(s.messages[2]))[0]]: { is_error: true } });
    expect(s.messages.at(-1)?.role).toBe("user");
    const view = buildView(s, { nowMs: clock.now(), policy: env.policy });
    expect(view.can.advance).toBe(true);
    expect(view.banners.some((b) => b.kind === "info")).toBe(true);
    // resumable: a new advance has a new budget
    s = await env.advance(s);
    expect(s.status).toBe("done");
  });

  it("AC-10: limit_time is also checked before each model step (time in a slow service counts)", async () => {
    const clock = new ManualClock();
    const driver = scriptedDriver([step("a", read()), step("b", read()), step("end", finishCall({ summary: "ok", evidence: ["FF-2214"] }))]);
    let slow = true;
    const env = makeEnv({
      driver,
      clock,
      transport: async (req, real) => {
        if (slow) {
          slow = false;
          clock.advance(8500);
        }
        return real.callTool(req);
      },
    });
    let s = await env.begin();
    expect(s.status).toBe("limit_time");
    expect(s.limitsUsed.modelSteps).toBe(1);
    s = await env.advance(s);
    expect(s.status).toBe("done");
  });

  it("AC-10: time a human spends at a gate is not counted against the budget", async () => {
    const clock = new ManualClock();
    const p = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([step("a", planCall([p.tool]), call("tracker__add_comment", p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]);
    const env = makeEnv({ driver, clock });
    let s = await env.begin();
    clock.advance(9 * 60 * 1000 - 1000); // inside the approval TTL of 10 minutes, far over the 8 s budget
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("stopped");
  });

  it("AC-10: limit_journal: a journal at its cap ends the run", async () => {
    const driver = scriptedDriver([step("a", read()), step("b", read())]);
    const env = makeEnv({ driver });
    const p = goodProposal("tracker.add_comment");
    const gated = makeEnv({ driver: scriptedDriver([step("a", planCall([p.tool]), call("tracker__add_comment", p.args, "w1")), step("end", finishCall({ status: "stopped", summary: "ok" }))]) });
    let s = await gated.begin();
    s = padJournal(s, MAX_JOURNAL_ENTRIES - 1, gated.clock);
    // a write that is already approved finishes completely (intent, call, record) even though the journal passes the cap
    s = await gated.approve(s, gated.gateOf(s));
    expect(s.status).toBe("limit_journal");
    expect(s.effects).toHaveLength(1);
    expect(s.journal.map((e) => e.type)).toEqual(expect.arrayContaining(["intent_logged", "effect_recorded"]));
    expect(s.journal.length).toBeGreaterThanOrEqual(MAX_JOURNAL_ENTRIES);
    expect(s.journal.length).toBeLessThan(MAX_JOURNAL_ENTRIES + 16);
    expect(s.statusReason).toMatch(/journal/);
    // and a plain run at the cap stops before its next model step
    let t = await env.start();
    t = padJournal(t, MAX_JOURNAL_ENTRIES, env.clock);
    t = await env.advance(t);
    expect(t.status).toBe("limit_journal");
    expect(driver.contexts).toHaveLength(0);
  });

  it("AC-10: limit_state: a state over 256 KB ends the run", async () => {
    const driver = scriptedDriver([step("a", read())]);
    const env = makeEnv({ driver, consistent: false });
    let s = await env.start();
    s = structuredClone(s);
    s.messages[0].content.push({ type: "text", text: "x".repeat(300 * 1024) });
    s = await env.advance(s);
    expect(s.status).toBe("limit_state");
    expect(s.statusReason).toMatch(/size cap/);
    expect(driver.contexts).toHaveLength(0);
  });
});
