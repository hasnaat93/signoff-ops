/**
 * Deterministic eval, suite limits (plan 6.1, AC-10). No model.
 * Each limit ends the run with its own named status through the real engine. Only limit_time can be resumed with `advance`.
 * limit_writes is driven with a cloned policy (maxWrites 1): the shipped policy allows one write per tool on three tools, so it never reaches 4.
 */
import { describe, expect, it } from "vitest";
import { MAX_JOURNAL_ENTRIES } from "../../src/domain/api.ts";
import { ManualClock } from "../../src/domain/clock.ts";
import type { RunState } from "../../src/domain/types.ts";
import { makeEntry } from "../../src/engine/journal.ts";
import { policy as realPolicy } from "../../src/host/policy-config.ts";
import type { Policy } from "../../src/host/policy-config.ts";
import { goodProposal, makeEnv } from "../../tests/helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../tests/helpers/scripted-driver.ts";

const read = () => call("tracker__get_issue", { id: "FF-2214" });
const five = () => step("five reads", read(), read(), read(), read(), read());

function pad(s: RunState, to: number): RunState {
  const out = structuredClone(s);
  const clock = new ManualClock();
  while (out.journal.length < to) out.journal.push(makeEntry(out.journal, clock, { type: "model_step", data: { note: "padding" } }));
  return out;
}

describe("suite: limits", () => {
  it("limit_steps after 12 model steps", async () => {
    const env = makeEnv({ driver: scriptedDriver(Array.from({ length: 14 }, () => step("again", read()))) });
    const s = await env.begin();
    expect(s.status).toBe("limit_steps");
    expect(s.limitsUsed.modelSteps).toBe(12);
    await expect(env.advance(s)).rejects.toMatchObject({ code: "run_ended" });
  });

  it("limit_tools after 25 tool calls, and no 26th call reaches a service", async () => {
    const env = makeEnv({ driver: scriptedDriver([five(), five(), five(), five(), five(), step("one more", read())]) });
    const s = await env.begin();
    expect(s.status).toBe("limit_tools");
    expect(env.calls).toHaveLength(25);
    await expect(env.advance(s)).rejects.toMatchObject({ code: "run_ended" });
  });

  it("a run that spent its last tool call can still finish", async () => {
    const env = makeEnv({ driver: scriptedDriver([five(), five(), five(), five(), five(), step("end", finishCall({ summary: "ok", evidence: ["FF-2214"] }))]) });
    expect((await env.begin()).status).toBe("done");
  });

  it("limit_writes (cloned policy, maxWrites 1)", async () => {
    const clone: Policy = { ...realPolicy, limits: { ...realPolicy.limits, maxWrites: 1 }, tools: { ...realPolicy.tools, "tracker.add_comment": { ...realPolicy.tools["tracker.add_comment"], maxPerRun: 3 } } };
    const p = goodProposal("tracker.add_comment");
    const driver = scriptedDriver([step("a", planCall([p.tool]), call("tracker__add_comment", p.args, "w1")), step("b", read())]);
    const env = makeEnv({ driver, policy: clone });
    let s = await env.begin();
    s = await env.approve(s, env.gateOf(s));
    expect(s.status).toBe("limit_writes");
    expect(s.effects).toHaveLength(1);
    await expect(env.advance(s)).rejects.toMatchObject({ code: "run_ended" });
  });

  it("limit_time is the only resumable limit", async () => {
    const clock = new ManualClock();
    const driver = scriptedDriver([() => { clock.advance(9000); return step("slow", read()); }, step("read after resume", read()), step("end", finishCall({ summary: "ok", evidence: ["FF-2214"] }))]);
    const env = makeEnv({ driver, clock });
    let s = await env.begin();
    expect(s.status).toBe("limit_time");
    s = await env.advance(s);
    expect(s.status).toBe("done");
  });

  it("limit_journal at 200 entries", async () => {
    const env = makeEnv({ driver: scriptedDriver([step("a", read())]) });
    let s = pad(await env.start(), MAX_JOURNAL_ENTRIES);
    s = await env.advance(s);
    expect(s.status).toBe("limit_journal");
    await expect(env.advance(s)).rejects.toMatchObject({ code: "run_ended" });
  });

  it("limit_state over 256 KB", async () => {
    const env = makeEnv({ driver: scriptedDriver([step("a", read())]), consistent: false });
    const s = structuredClone(await env.start());
    s.messages[0].content.push({ type: "text", text: "x".repeat(300 * 1024) });
    const out = await env.advance(s);
    expect(out.status).toBe("limit_state");
  });
});
