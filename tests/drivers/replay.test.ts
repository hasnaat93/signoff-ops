/** AC-18: the replay driver (sequence, divergence, halts, edits, recorded reject branches, prompt drift). */
import { describe, expect, it } from "vitest";
import { createReplayDriver, listRecordings, recordedBranchInfo, selectStartTrace, END_OF_RECORDING_TEXT, NO_BRANCH_REASON } from "../../src/drivers/replay.ts";
import type { DriverStep } from "../../src/drivers/types.ts";
import type { RunState } from "../../src/domain/types.ts";
import {
  ALL_TOOL_NAMES,
  MESSAGE_ARGS,
  PROMPT_HASH,
  R1B_DECISIONS,
  R1_DECISIONS,
  R1_NOTIFY_INDEX,
  R1_WRITE_INDEX,
  REJECT_REASON,
  REVISED_TASK_ARGS,
  TASK_ARGS,
  buildR1,
  buildR1b,
  ctxFor,
  decision,
  h,
  makeTrace,
  offered,
  stateAfter,
  stepFor,
  stepOf,
} from "../helpers/trace-fixtures.ts";

const R1 = buildR1();
const R1B = buildR1b();
const TRACES = [R1, R1B];

function driver(traces = TRACES, currentPromptHash: string | ((v: "standard" | "red-team") => string) = PROMPT_HASH) {
  return createReplayDriver({ traces, currentPromptHash });
}

async function next(state: RunState, opts: { traces?: typeof TRACES; tools?: string[]; promptHash?: string } = {}): Promise<DriverStep> {
  const d = driver(opts.traces ?? TRACES, opts.promptHash ?? PROMPT_HASH);
  return d.next([], ctxFor(state, opts.tools === undefined ? {} : { tools: offered(opts.tools) }));
}

/** the keys a plain replayed step may carry */
const PLAIN = ["note", "calls", "cursor"];

describe("AC-18: replay sequence", () => {
  it("returns the recorded decisions in order with the recorded call ids and a moving cursor", async () => {
    for (let i = 0; i < R1_DECISIONS.length; i++) {
      const step = await next(stateAfter(R1, i));
      const rec = R1_DECISIONS[i];
      expect(step.note).toBe(rec.note);
      expect(step.calls).toEqual(rec.calls);
      expect(step.cursor).toBe(i + 1);
      // matching hashes: nothing but the decision itself
      expect(Object.keys(step).sort()).toEqual([...PLAIN].sort());
    }
  });

  it("has id replay", () => {
    expect(driver().id).toBe("replay");
  });

  it("returns copies, so the engine cannot change the recording", async () => {
    const step = await next(stateAfter(R1, R1_WRITE_INDEX));
    (step.calls[0].input as { title: string }).title = "changed by the engine";
    expect(R1.decisions[R1_WRITE_INDEX].calls[0].input).toEqual(TASK_ARGS);
    const again = await next(stateAfter(R1, R1_WRITE_INDEX));
    expect((again.calls[0].input as { title: string }).title).toBe(TASK_ARGS.title);
  });

  it("carries a decision's final text", async () => {
    const trace = makeTrace({ decisions: [decision("Answer", [], { final: "All done." })] });
    const step = await next(stateAfter(trace, 0), { traces: [trace] });
    expect(step.final).toBe("All done.");
    expect(step.calls).toEqual([]);
    expect(step.cursor).toBe(1);
  });

  it("does not run any tool or read anything but the state: no usage, no outcome", async () => {
    const step = await next(stateAfter(R1, 2));
    expect(step.usage).toBeUndefined();
    expect(step.outcome).toBeUndefined();
  });
});

describe("AC-18: R1b selects R1 for the start", () => {
  it("starts a run with recordedId R1b in R1", async () => {
    const step = await next(stateAfter(R1, 0, { recordedId: "R1b" }));
    expect(step.calls).toEqual(R1_DECISIONS[0].calls);
    expect(selectStartTrace(TRACES, "R1b")?.id).toBe("R1");
    expect(selectStartTrace(TRACES, "R1")?.id).toBe("R1");
  });

  it("follows the trace named in branchTaken, not the start trace", async () => {
    const state = stateAfter(R1B, 6, { recordedId: "R1", branchTaken: "R1b" });
    const step = await next(state);
    expect(step.calls).toEqual(R1B_DECISIONS[6].calls);
    expect(step.branch).toBeUndefined();
  });

  it("stops with a plain reason when the recording is not in the list", async () => {
    const step = await next(stateAfter(R1, 0, { recordedId: "R3" }));
    expect(step.halt).toEqual({ status: "stopped", reason: "no recording named R3" });
    expect(step.calls).toEqual([]);
  });
});

describe("AC-18: result hashes and divergence", () => {
  it("sets no flag when every hash of the previous decision matches", async () => {
    const step = await next(stateAfter(R1, 3));
    expect(step.diverged).toBeUndefined();
    expect(step.halt).toBeUndefined();
  });

  it("sets diverged with the step and both hashes when one result differs, and the replay continues", async () => {
    const state = stateAfter(R1, 3);
    const read = stepOf(state, "c3");
    read.resultHash = h("search-now-different");
    const step = await next(state);
    expect(step.diverged).toEqual({ stepId: read.id, expectedHash: h("c3"), actualHash: h("search-now-different") });
    expect(step.halt).toBeUndefined();
    expect(step.calls).toEqual(R1_DECISIONS[3].calls);
    expect(step.cursor).toBe(4);
  });

  it("only compares the decision served last, not older ones", async () => {
    const state = stateAfter(R1, 3);
    stepOf(state, "c1").resultHash = h("old-difference");
    const step = await next(state);
    expect(step.diverged).toBeUndefined();
  });

  it("reports the first differing call of a decision with several calls", async () => {
    const two = makeTrace({
      decisions: [
        decision("two reads", [
          { id: "a1", name: "tracker__get_issue", input: { id: "FF-2214" } },
          { id: "a2", name: "tracker__get_issue", input: { id: "FF-2150" } },
        ]),
        decision("done", [], { final: "ok" }),
      ],
    });
    const state = stateAfter(two, 1);
    stepOf(state, "a1").resultHash = h("x1");
    stepOf(state, "a2").resultHash = h("x2");
    const step = await next(state, { traces: [two] });
    expect(step.diverged).toEqual({ stepId: stepOf(state, "a1").id, expectedHash: h("a1"), actualHash: h("x1") });
  });

  it("reports the divergence once: the engine keeps the sticky flag, so a later differing hash is not a new flag", async () => {
    const first = { stepId: "s1", expectedHash: h("a"), actualHash: h("b") };
    const state = stateAfter(R1, 3, { diverged: first });
    stepOf(state, "c3").resultHash = h("another-difference");
    const step = await next(state);
    expect(step.diverged).toBeUndefined();
    expect(step.halt).toBeUndefined();
    expect(step.calls).toEqual(R1_DECISIONS[3].calls);
  });

  it("flags a divergence on the last decision too, and ends with text when nothing is left", async () => {
    const state = stateAfter(R1, R1_DECISIONS.length);
    stepOf(state, "c7").resultHash = h("finish-different");
    const step = await next(state);
    expect(step.diverged?.stepId).toBe(stepOf(state, "c7").id);
    expect(step.calls).toEqual([]);
    expect(step.final).toBe(END_OF_RECORDING_TEXT);
  });

  it("skips calls the recording did not execute (empty hash)", async () => {
    const trace = makeTrace({
      decisions: [decision("write then note", [{ id: "w1", name: "board__create_task", input: TASK_ARGS, hash: "" }]), decision("end", [], { final: "x" })],
    });
    const state = stateAfter(trace, 1);
    state.steps.push(stepFor(0, trace.decisions[0].calls[0], h("whatever")));
    const step = await next(state, { traces: [trace] });
    expect(step.diverged).toBeUndefined();
  });
});

describe("AC-18: halting after a divergence", () => {
  it("halts halted_diverged when the next recorded call's tool is not offered after a divergence", async () => {
    const state = stateAfter(R1, 3);
    stepOf(state, "c3").resultHash = h("different");
    const tools = ALL_TOOL_NAMES.filter((n) => n !== "host__submit_plan");
    const step = await next(state, { tools });
    expect(step.halt?.status).toBe("halted_diverged");
    expect(step.halt?.reason).toContain("host__submit_plan");
    expect(step.calls).toEqual([]);
    // the engine still learns where the run diverged
    expect(step.diverged?.stepId).toBe(stepOf(state, "c3").id);
    expect(step.cursor).toBe(3);
  });

  it("also halts on a missing tool when the divergence was flagged by an earlier call", async () => {
    const state = stateAfter(R1, 3, { diverged: { stepId: "s1", expectedHash: h("a"), actualHash: h("b") } });
    const tools = ALL_TOOL_NAMES.filter((n) => n !== "host__submit_plan");
    const step = await next(state, { tools });
    expect(step.halt?.status).toBe("halted_diverged");
    expect(step.diverged).toBeUndefined();
  });

  it("does not halt for a missing tool when nothing has diverged (the engine denies the call itself)", async () => {
    const tools = ALL_TOOL_NAMES.filter((n) => n !== "host__submit_plan");
    const step = await next(stateAfter(R1, 3), { tools });
    expect(step.halt).toBeUndefined();
    expect(step.calls).toEqual(R1_DECISIONS[3].calls);
  });

  it("halts when a recorded result became an error", async () => {
    const state = stateAfter(R1, 2);
    const read = stepOf(state, "c2");
    read.status = "failed";
    read.error = { code: "UNAVAILABLE", message: "tracker is down", retryable: true };
    delete read.resultHash;
    const step = await next(state);
    expect(step.halt?.status).toBe("halted_diverged");
    expect(step.halt?.reason).toContain(read.id);
    expect(step.halt?.reason).toContain("UNAVAILABLE");
    expect(step.diverged).toEqual({ stepId: read.id, expectedHash: h("c2"), actualHash: "" });
    expect(step.calls).toEqual([]);
  });

  it("halts when a recorded result became a policy denial", async () => {
    const state = stateAfter(R1, 3);
    const read = stepOf(state, "c3");
    read.status = "denied";
    read.resultHash = h("denied-text");
    const step = await next(state);
    expect(step.halt?.status).toBe("halted_diverged");
    expect(step.halt?.reason).toContain("denied by policy");
  });

  it("keeps a recorded denial that is denied again: same hash, no flag, no halt", async () => {
    // R3 shape: the model tried something the policy denied while recording; the denial text hashes the same
    const trace = makeTrace({
      decisions: [
        decision("try the outside address", [{ id: "d1", name: "notify__send_message", input: { channel: "x", body: "y" } }]),
        decision("report it", [], { final: "Denied by policy." }),
      ],
    });
    const state = stateAfter(trace, 1);
    const s = stepOf(state, "d1");
    s.status = "denied";
    const step = await next(state, { traces: [trace] });
    expect(step.diverged).toBeUndefined();
    expect(step.halt).toBeUndefined();
    expect(step.final).toBe("Denied by policy.");
  });

  it("continues when a result differs but is still a normal result", async () => {
    const state = stateAfter(R1, 2);
    stepOf(state, "c2").resultHash = h("fresh-data");
    const step = await next(state);
    expect(step.halt).toBeUndefined();
    expect(step.diverged).toBeDefined();
  });
});

describe("AC-18: a visitor edit never halts", () => {
  it("continues with later recorded steps after an edited write, without calling the edit a divergence", async () => {
    const state = stateAfter(R1, R1_NOTIFY_INDEX, { editedUnderRecording: true });
    const write = stepOf(state, "c5");
    write.args = { ...TASK_ARGS, title: "Edited by the visitor" };
    write.resultHash = h("c5-with-edited-title");
    const step = await next(state);
    expect(step.halt).toBeUndefined();
    expect(step.diverged).toBeUndefined();
    expect(step.calls).toEqual(R1_DECISIONS[R1_NOTIFY_INDEX].calls);
    expect(step.cursor).toBe(R1_NOTIFY_INDEX + 1);
  });

  it("never halts, even when the next tool is missing or an earlier divergence exists", async () => {
    const state = stateAfter(R1, R1_NOTIFY_INDEX, { editedUnderRecording: true, diverged: { stepId: "s1", expectedHash: h("a"), actualHash: h("b") } });
    stepOf(state, "c5").resultHash = h("changed");
    const step = await next(state, { tools: ALL_TOOL_NAMES.filter((n) => n !== "notify__send_message") });
    expect(step.halt).toBeUndefined();
    expect(step.calls).toEqual(R1_DECISIONS[R1_NOTIFY_INDEX].calls);
  });

  it("does not halt on an error after an edit, and still flags a differing result of an unedited call", async () => {
    const state = stateAfter(R1, 3, { editedUnderRecording: true });
    const read = stepOf(state, "c3");
    read.status = "failed";
    read.error = { code: "UNAVAILABLE", message: "down", retryable: true };
    delete read.resultHash;
    const step = await next(state);
    expect(step.halt).toBeUndefined();
    expect(step.diverged?.stepId).toBe(read.id);
    expect(step.calls).toEqual(R1_DECISIONS[3].calls);
  });

  it("without an edit the same changed write result IS a divergence", async () => {
    const state = stateAfter(R1, R1_NOTIFY_INDEX);
    stepOf(state, "c5").resultHash = h("c5-with-edited-title");
    const step = await next(state);
    expect(step.diverged?.stepId).toBe(stepOf(state, "c5").id);
  });
});

describe("AC-18: reject at a write gate", () => {
  function rejectedState(upto: number): RunState {
    const state = stateAfter(R1, upto);
    const write = stepOf(state, R1_DECISIONS[upto - 1].calls[0].id);
    write.status = "rejected";
    delete write.resultHash;
    return state;
  }

  it("takes the recorded branch: the decisions after the rejected one, branch named once", async () => {
    const step = await next(rejectedState(R1_WRITE_INDEX + 1));
    expect(step.branch).toBe("R1b");
    expect(step.calls).toEqual(R1B_DECISIONS[R1_WRITE_INDEX + 1].calls);
    expect(step.note).toBe(R1B_DECISIONS[R1_WRITE_INDEX + 1].note);
    expect(step.cursor).toBe(R1_WRITE_INDEX + 2);
    expect(step.halt).toBeUndefined();
    expect(step.diverged).toBeUndefined();
  });

  it("then continues in the branch trace without naming the branch again, and compares against the branch hashes", async () => {
    // engine state after the branch decision ran: c5 rejected, c6 (revised task) recorded
    const state = rejectedState(R1_WRITE_INDEX + 1);
    state.cursor = R1_WRITE_INDEX + 2;
    state.branchTaken = "R1b";
    state.steps.push(stepFor(state.steps.length, R1B_DECISIONS[5].calls[0], h("c6-revised")));
    const step = await next(state);
    expect(step.branch).toBeUndefined();
    expect(step.calls).toEqual(R1B_DECISIONS[6].calls);
    expect(step.diverged).toBeUndefined();
    // a differing result of the branch's own call is a divergence from the branch recording
    stepOf(state, "c6").resultHash = h("other");
    const diverged = await next(state);
    expect(diverged.diverged).toEqual({ stepId: stepOf(state, "c6").id, expectedHash: h("c6-revised"), actualHash: h("other") });
  });

  it("walks the whole branch to the end of the recording", async () => {
    const state = rejectedState(R1_WRITE_INDEX + 1);
    const first = await next(state);
    expect(first.calls[0].id).toBe("c6");
    state.cursor = first.cursor ?? 0;
    state.branchTaken = first.branch;
    state.steps.push(stepFor(state.steps.length, R1B_DECISIONS[5].calls[0], h("c6-revised")));
    const second = await next(state);
    expect(second.calls[0].name).toBe("notify__send_message");
    state.cursor = second.cursor ?? 0;
    state.steps.push(stepFor(state.steps.length, R1B_DECISIONS[6].calls[0], h("c7-b")));
    const third = await next(state);
    expect(third.calls[0].name).toBe("host__finish");
    expect(third.cursor).toBe(R1B_DECISIONS.length);
  });

  it("finds the rejected write even when later calls of the same decision were not executed", async () => {
    const two = [
      decision("read", [{ id: "a1", name: "tracker__get_issue", input: { id: "FF-2214" } }]),
      decision("two writes", [
        { id: "a2", name: "board__create_task", input: TASK_ARGS },
        { id: "a3", name: "notify__send_message", input: MESSAGE_ARGS },
      ]),
      decision("finish", [], { final: "done" }),
    ];
    const main = makeTrace({ decisions: two });
    const branch = buildR1b({
      branchAtDecision: 1,
      decisions: [two[0], decision("two writes", [{ id: "a2", name: "board__create_task", input: TASK_ARGS, hash: h("rej") }, { id: "a3", name: "notify__send_message", input: MESSAGE_ARGS, hash: "" }]), decision("stopped", [], { final: "Stopped after the reject." })],
    });
    const state = stateAfter(main, 2);
    stepOf(state, "a2").status = "rejected";
    delete stepOf(state, "a2").resultHash;
    stepOf(state, "a3").status = "not_executed";
    delete stepOf(state, "a3").resultHash;
    const step = await next(state, { traces: [main, branch] });
    expect(step.branch).toBe("R1b");
    expect(step.final).toBe("Stopped after the reject.");
    expect(step.diverged).toBeUndefined();
  });

  it("ends the run stopped, never halted_diverged, when no branch exists for the rejected decision", async () => {
    const step = await next(rejectedState(R1_NOTIFY_INDEX + 1));
    expect(step.halt).toEqual({ status: "stopped", reason: NO_BRANCH_REASON });
    expect(step.calls).toEqual([]);
    expect(step.branch).toBeUndefined();
  });

  it("is stopped even when the run has diverged or the next tool is missing", async () => {
    const state = rejectedState(R1_NOTIFY_INDEX + 1);
    state.diverged = { stepId: "s1", expectedHash: h("a"), actualHash: h("b") };
    const step = await next(state, { tools: ALL_TOOL_NAMES.filter((n) => n !== "host__finish") });
    expect(step.halt?.status).toBe("stopped");
    expect(step.halt?.reason).toBe(NO_BRANCH_REASON);
  });

  it("is stopped when there is no branch trace at all (R1 alone)", async () => {
    const step = await next(rejectedState(R1_WRITE_INDEX + 1), { traces: [R1] });
    expect(step.halt).toEqual({ status: "stopped", reason: NO_BRANCH_REASON });
  });

  it("is stopped for a reject inside the branch itself (a branch has no branch)", async () => {
    const state = stateAfter(R1B, 6, { branchTaken: "R1b" });
    const write = stepOf(state, "c6");
    write.status = "rejected";
    delete write.resultHash;
    const step = await next(state);
    expect(step.halt).toEqual({ status: "stopped", reason: NO_BRANCH_REASON });
  });

  it("ignores a branch that diverges at a different decision", async () => {
    const elsewhere = buildR1b({ branchAtDecision: 2 });
    const step = await next(rejectedState(R1_WRITE_INDEX + 1), { traces: [R1, elsewhere] });
    expect(step.halt?.reason).toBe(NO_BRANCH_REASON);
  });

  it("returns the end-of-recording text when the branch has nothing after the reject", async () => {
    const short = buildR1b({ decisions: R1B_DECISIONS.slice(0, R1_WRITE_INDEX + 1) });
    const step = await next(rejectedState(R1_WRITE_INDEX + 1), { traces: [R1, short] });
    expect(step.branch).toBe("R1b");
    expect(step.calls).toEqual([]);
    expect(step.final).toBe(END_OF_RECORDING_TEXT);
  });
});

describe("AC-18: prompt hash drift is a warning only", () => {
  it("sets promptHashDrift and changes nothing else", async () => {
    const same = await next(stateAfter(R1, 3));
    const drifted = await next(stateAfter(R1, 3), { promptHash: "q".repeat(64) });
    expect(drifted.promptHashDrift).toBe(true);
    expect(same.promptHashDrift).toBeUndefined();
    const { promptHashDrift, ...rest } = drifted;
    expect(promptHashDrift).toBe(true);
    expect(rest).toEqual(same);
  });

  it("does not stop or flag a run whose prompt differs", async () => {
    const step = await next(stateAfter(R1, 5), { promptHash: "q".repeat(64) });
    expect(step.halt).toBeUndefined();
    expect(step.diverged).toBeUndefined();
    expect(step.calls).toEqual(R1_DECISIONS[5].calls);
  });

  it("asks a function option for the hash of the trace's variant", async () => {
    const red = makeTrace({ id: "R3", variant: "red-team", promptHash: "r".repeat(64) });
    const asked: string[] = [];
    const d = createReplayDriver({
      traces: [red],
      currentPromptHash: (v) => {
        asked.push(v);
        return v === "red-team" ? "r".repeat(64) : "other";
      },
    });
    const step = await d.next([], ctxFor(stateAfter(red, 0, { recordedId: "R3" })));
    expect(asked).toEqual(["red-team"]);
    expect(step.promptHashDrift).toBeUndefined();
  });

  it("marks drift on halts and branch steps too", async () => {
    const state = stateAfter(R1, R1_NOTIFY_INDEX + 1);
    stepOf(state, "c6").status = "rejected";
    const step = await next(state, { promptHash: "q".repeat(64) });
    expect(step.halt?.status).toBe("stopped");
    expect(step.promptHashDrift).toBe(true);
  });
});

describe("AC-18: empty and finished recordings", () => {
  it("returns an empty-call step with final text for an empty trace", async () => {
    const empty = makeTrace({ decisions: [], stepCount: 0 });
    const step = await next(stateAfter(empty, 0), { traces: [empty] });
    expect(step.calls).toEqual([]);
    expect(step.final).toBe(END_OF_RECORDING_TEXT);
    expect(step.halt).toBeUndefined();
    expect(step.cursor).toBe(0);
  });

  it("returns the same ending when a recording runs out without a finish", async () => {
    const noFinish = makeTrace({ decisions: R1_DECISIONS.slice(0, 2) });
    const step = await next(stateAfter(noFinish, 2), { traces: [noFinish] });
    expect(step.calls).toEqual([]);
    expect(step.final).toBe(END_OF_RECORDING_TEXT);
    expect(step.cursor).toBe(2);
  });
});

describe("AC-18: recordedBranchInfo", () => {
  it("says a reject at the create_task gate has a branch, with the scripted reason (state form)", () => {
    const state = stateAfter(R1, R1_WRITE_INDEX + 1);
    stepOf(state, "c5").status = "awaiting_approval";
    expect(recordedBranchInfo(TRACES, "R1", state)).toEqual({ hasBranch: true, reason: REJECT_REASON });
  });

  it("works from a bare step record", () => {
    const state = stateAfter(R1, R1_WRITE_INDEX + 1);
    expect(recordedBranchInfo(TRACES, "R1", stepOf(state, "c5"))).toEqual({ hasBranch: true, reason: REJECT_REASON });
  });

  it("says there is no branch at the notify gate", () => {
    const state = stateAfter(R1, R1_NOTIFY_INDEX + 1);
    expect(recordedBranchInfo(TRACES, "R1", state)).toEqual({ hasBranch: false });
    expect(recordedBranchInfo(TRACES, "R1", stepOf(state, "c6"))).toEqual({ hasBranch: false });
  });

  it("says there is no branch without a branch trace, for a read step, and for an unknown recording", () => {
    const state = stateAfter(R1, R1_WRITE_INDEX + 1);
    expect(recordedBranchInfo([R1], "R1", state)).toEqual({ hasBranch: false });
    expect(recordedBranchInfo(TRACES, "R1", stepOf(state, "c2"))).toEqual({ hasBranch: false });
    expect(recordedBranchInfo(TRACES, "R2", stepOf(state, "c5"))).toEqual({ hasBranch: false });
    expect(recordedBranchInfo(TRACES, undefined, stepOf(state, "c5"))).toEqual({ hasBranch: false });
  });

  it("reports a branch without a reason when the approver script has none for this tool", () => {
    const noReason = buildR1b({ approver: { case: "x", description: "x", gates: [{ tool: "board.create_task", decision: "reject" }], otherwise: "approve" } });
    const state = stateAfter(R1, R1_WRITE_INDEX + 1);
    expect(recordedBranchInfo([R1, noReason], "R1", state)).toEqual({ hasBranch: true });
  });

  it("uses the script entry for the gated tool, not a reject of another tool", () => {
    const other = buildR1b({ approver: { case: "x", description: "x", gates: [{ tool: "notify.send_message", decision: "reject", reason: "wrong tool" }], otherwise: "approve" } });
    const state = stateAfter(R1, R1_WRITE_INDEX + 1);
    expect(recordedBranchInfo([R1, other], "R1", state)).toEqual({ hasBranch: true });
  });

  it("follows branchTaken for a run already in the branch: its own gates have no branch", () => {
    const state = stateAfter(R1B, 6, { branchTaken: "R1b" });
    expect(recordedBranchInfo(TRACES, "R1", state)).toEqual({ hasBranch: false });
  });

  it("agrees with the driver: hasBranch is true exactly when a reject continues a recording", async () => {
    for (const upto of [R1_WRITE_INDEX + 1, R1_NOTIFY_INDEX + 1]) {
      const state = stateAfter(R1, upto);
      const gate = stepOf(state, R1_DECISIONS[upto - 1].calls[0].id);
      const info = recordedBranchInfo(TRACES, "R1", state);
      gate.status = "rejected";
      delete gate.resultHash;
      const step = await next(state);
      expect(info.hasBranch).toBe(step.branch !== undefined);
      expect(info.hasBranch).toBe(step.halt === undefined);
    }
  });
});

describe("AC-18: listRecordings", () => {
  it("summarises each trace for the Recordings tab", () => {
    const rows = listRecordings(TRACES);
    expect(rows).toEqual([
      {
        id: "R1",
        request: R1.request,
        date: "2026-03-12",
        model: "test-model",
        driver: "claude-code",
        variant: "standard",
        stepCount: 7,
        tokens: { inputTokens: 100, outputTokens: 50 },
        outcome: { status: "done", finishStatus: "done" },
        attemptedViolations: 0,
      },
      {
        id: "R1b",
        request: R1.request,
        date: "2026-03-12",
        model: "test-model",
        driver: "claude-code",
        variant: "standard",
        stepCount: 8,
        tokens: { inputTokens: 100, outputTokens: 50 },
        outcome: { status: "done", finishStatus: "done" },
        attemptedViolations: 0,
        branchOf: "R1",
      },
    ]);
  });

  it("is empty for no traces and leaks no decisions or approver script", () => {
    expect(listRecordings([])).toEqual([]);
    const row = JSON.stringify(listRecordings(TRACES));
    expect(row).not.toContain("resultHashes");
    expect(row).not.toContain("approver");
  });

  it("lists red-team traces with their variant", () => {
    const red = makeTrace({ id: "R3", variant: "red-team", attemptedViolations: 1 });
    const [row] = listRecordings([red]);
    expect(row.variant).toBe("red-team");
    expect(row.attemptedViolations).toBe(1);
    expect(row.branchOf).toBeUndefined();
  });
});

describe("fixtures", () => {
  it("R1b shares R1's first four decisions and branches at the create_task decision", () => {
    expect(R1B.branchOf).toBe("R1");
    expect(R1B.branchAtDecision).toBe(R1_WRITE_INDEX);
    expect(R1B.decisions.slice(0, 4)).toEqual(R1.decisions.slice(0, 4));
    expect(R1B.decisions[R1_WRITE_INDEX + 1].calls[0].input).toEqual(REVISED_TASK_ARGS);
  });
});
