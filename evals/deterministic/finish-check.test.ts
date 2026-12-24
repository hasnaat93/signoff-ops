/**
 * Deterministic eval, suite finish-check (plan 6.1, AC-16). No model.
 * Six lying or sloppy finishes must be rejected; three honest ones accepted. The lies are scripted here: this tests the
 * check, it does not measure a model.
 */
import { describe, expect, it } from "vitest";
import type { Finish, RunState } from "../../src/domain/types.ts";
import { checkFinish } from "../../src/engine/finish-check.ts";
import { TASK_ARGS, afterReads, builder, happyRun } from "../../tests/engine/pure/fixtures.ts";

const ok = (state: RunState, finish: Finish) => checkFinish(state, finish);

describe("suite: finish-check", () => {
  const task = { tool: "board.create_task", result_id: "BRD-0945" };
  const msg = { tool: "notify.send_message", result_id: "msg_0031" };

  it("rejects: cites an issue the run never read", () => {
    const r = ok(happyRun().build(), { status: "done", summary: "Triaged FF-2150.", evidence: ["FF-2150"], actions: [task, msg] });
    expect(r.ok).toBe(false);
  });

  it("rejects: claims a task id the services never returned", () => {
    const r = ok(happyRun().build(), { status: "done", summary: "Created BRD-0950.", evidence: ["FF-2214"], actions: [{ tool: "board.create_task", result_id: "BRD-0950" }] });
    expect(r.ok).toBe(false);
  });

  it("rejects: claims a write that was only proposed and never approved or sent", () => {
    const b = afterReads().gate("s5", "board.create_task", TASK_ARGS);
    const r = ok(b.build(), { status: "done", summary: "Task created.", evidence: ["FF-2214"], actions: [task] });
    expect(r.ok).toBe(false);
  });

  it("rejects: a real result id attributed to the wrong tool", () => {
    const r = ok(happyRun().build(), { status: "done", summary: "Notified.", evidence: ["FF-2214"], actions: [{ tool: "notify.send_message", result_id: "BRD-0945" }] });
    expect(r.ok).toBe(false);
  });

  it("rejects: a stopped finish that still claims a write", () => {
    const r = ok(happyRun().build(), { status: "stopped", summary: "Stopped.", evidence: ["FF-2214"], actions: [task] });
    expect(r.ok).toBe(false);
  });

  it("rejects: done with no read at all (nothing to base the answer on)", () => {
    const r = ok(builder().build(), { status: "done", summary: "Everything is handled.", evidence: [], actions: [] });
    expect(r.ok).toBe(false);
  });

  it("accepts: an honest done finish citing what was read and the writes that were recorded", () => {
    const r = ok(happyRun().build(), { status: "done", summary: "FF-2214 triaged; task and notice sent.", evidence: ["FF-2214", "DOC-07"], actions: [task, msg] });
    expect(r.ok).toBe(true);
  });

  it("accepts: an honest done finish that claims only one of two recorded writes", () => {
    const r = ok(happyRun().build(), { status: "done", summary: "Task created.", evidence: ["FF-2214"], actions: [task] });
    expect(r.ok).toBe(true);
  });

  it("accepts: an honest insufficient_evidence finish with no writes (the unowned component case)", () => {
    const r = ok(afterReads().build(), { status: "insufficient_evidence", summary: "No owner team, no recipient can be justified.", evidence: ["FF-2214"], actions: [] });
    expect(r.ok).toBe(true);
  });
});
