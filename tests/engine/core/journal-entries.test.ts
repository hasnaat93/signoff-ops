import { describe, expect, it } from "vitest";
import { JOURNAL_TYPES } from "../../../src/domain/types.ts";
import type { JournalType, RunState } from "../../../src/domain/types.ts";
import { verifyJournal } from "../../../src/engine/journal.ts";
import { goodProposal, makeEnv, modelNameOf } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../helpers/scripted-driver.ts";
import type { ScriptItem } from "../../helpers/scripted-driver.ts";

const read = () => call("tracker__get_issue", { id: "FF-2214" });
const task = goodProposal("board.create_task");

function script(extra: ScriptItem[] = []): ScriptItem[] {
  return [step("go", planCall(["board.create_task"]), read(), call(modelNameOf(task.tool), task.args, "w1")), ...extra];
}

describe("AC-14: the engine writes every kind of journal entry, with a valid chain", () => {
  it("AC-14: across the scenarios every journal type is written at least once and every journal verifies", async () => {
    const seen = new Set<JournalType>();
    const note = (s: RunState): void => {
      expect(verifyJournal(s.journal)).toEqual({ ok: true });
      for (const e of s.journal) seen.add(e.type);
    };

    // happy path with a lying finish first
    {
      const env = makeEnv({ driver: scriptedDriver(script([step("lie", finishCall({ summary: "x", evidence: ["FF-0001"] })), step("end", finishCall({ summary: "ok", evidence: ["FF-2214"], actions: [{ tool: "board.create_task", result_id: "BRD-0945" }] }))])) });
      let s = await env.begin();
      s = await env.approve(s, env.gateOf(s));
      note(s);
    }
    // tamper -> void, expiry -> reissue
    {
      const env = makeEnv({ driver: scriptedDriver(script([step("end", finishCall({ status: "stopped", summary: "ok" }))])) });
      let s = await env.begin();
      const id = env.gateOf(s);
      s = await env.approve(s, id, { hold: true });
      s = await env.apply(s, { action: "tamper", stepId: id });
      s = await env.advance(s);
      env.clock.advance(601_000);
      s = await env.advance(s);
      s = await env.apply(s, { action: "reissue", stepId: id });
      note(s);
    }
    // crash and reconcile
    {
      const env = makeEnv({ driver: scriptedDriver(script([step("end", finishCall({ status: "stopped", summary: "ok" }))])) });
      let s = await env.begin();
      s = await env.apply(s, { action: "arm_crash", point: "after_send" });
      s = await env.approve(s, env.gateOf(s));
      s = await env.apply(s, { action: "retry" });
      note(s);
    }
    // flaky service: retries scheduled, then an exhausted write
    {
      const env = makeEnv({ driver: scriptedDriver(script([step("end", finishCall({ status: "stopped", summary: "ok" }))])) });
      let s = await env.begin({ flaky: { tool: "board.create_task", failFirst: 3 } });
      s = await env.approve(s, env.gateOf(s));
      note(s);
      s = await env.apply(s, { action: "retry" });
      note(s);
    }
    // branch and divergence signals
    {
      const env = makeEnv({
        driver: scriptedDriver([{ note: "a", calls: [read()], branch: "b", diverged: { stepId: "s1", expectedHash: "a".repeat(64), actualHash: "b".repeat(64) } }, step("end", finishCall({ summary: "ok", evidence: ["FF-2214"] }))]),
      });
      note(await env.begin());
    }
    expect([...seen].sort()).toEqual([...JOURNAL_TYPES].sort());
  });
});
