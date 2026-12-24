/**
 * POST /api/run through the real handler: guard, seal, fresh host and engine per request, view, seal again.
 * Every action goes through `createRunHandler` with a manual clock and a recording sleep, so expiry and retries run
 * without waiting. The tool servers, policy, gate and journal are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManualClock, recordingSleep } from "../../src/domain/clock.ts";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { MAX_JOURNAL_ENTRIES, MAX_STATE_BYTES } from "../../src/domain/api.ts";
import type { RunAction } from "../../src/domain/api.ts";
import { openSeal, sealState } from "../../src/domain/seal.ts";
import { TraceSchema } from "../../src/domain/trace.ts";
import type { Trace } from "../../src/domain/trace.ts";
import type { RunState } from "../../src/domain/types.ts";
import type { RunView } from "../../src/domain/view.ts";
import { promptHash } from "../../src/drivers/prompts.ts";
import { decisionsFromState } from "../../src/engine/recording.ts";
import { verifyJournal } from "../../src/engine/journal.ts";
import { stateSize } from "../../src/engine/state.ts";
import { compactState, createRunHandler, enforceCaps, SEALABLE_STATE_BYTES } from "../../src/api/run.ts";
import { catalogBuildCount } from "../../src/api/instance.ts";
import type { RequestHost } from "../../src/api/instance.ts";

// A spy around the request host: how many were created and closed, and a switch to make one fail.
const hostSpy = vi.hoisted(() => ({ created: 0, closed: 0, failCreate: false, failSnapshot: false }));
vi.mock("../../src/api/instance.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/api/instance.ts")>();
  return {
    ...orig,
    createRequestHost: async (o: Parameters<typeof orig.createRequestHost>[0]): Promise<RequestHost> => {
      if (hostSpy.failCreate) {
        hostSpy.failCreate = false;
        throw new Error("boom: internal detail that must not reach the visitor");
      }
      const r = await orig.createRequestHost(o);
      hostSpy.created += 1;
      const host = {
        catalog: () => r.host.catalog(),
        callTool: (req: Parameters<typeof r.host.callTool>[0]) => r.host.callTool(req),
        snapshot: () => {
          if (hostSpy.failSnapshot) {
            hostSpy.failSnapshot = false;
            throw new Error("boom: snapshot");
          }
          return r.host.snapshot();
        },
        close: async () => {
          hostSpy.closed += 1;
          await r.host.close();
        },
      };
      return { host: host as unknown as RequestHost["host"], context: r.context };
    },
  };
});

const SECRET = "run-test-secret-0123456789-abcdefghijklmnop";
const ORIGIN = "https://demo.example.test";
const REQUEST = "Triage the latest open P1 or P2 issue, prepare a technical analysis, create a development task with acceptance criteria, and notify the responsible team.";
const TTL_MS = 600 * 1000;

interface Reply {
  status: number;
  body: any;
  headers: Headers;
}

function makeClient(opts: { traces?: readonly Trace[]; clock?: ManualClock } = {}) {
  const clock = opts.clock ?? new ManualClock();
  const rec = recordingSleep(clock);
  let n = 0;
  const handler = createRunHandler({ clock, sleep: rec.sleep, env: () => ({ SEAL_SECRET: SECRET }), traces: opts.traces ?? [], newRunId: () => `r-test${++n}` });
  async function call(action: RunAction, sealed?: string): Promise<Reply> {
    resetRateLimiter();
    const res = await handler(new Request(`${ORIGIN}/api/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sealed === undefined ? { action } : { action, sealed }) }));
    return { status: res.status, body: await res.json(), headers: res.headers };
  }
  /** a successful call: returns the new sealed state, its opened state and the view */
  async function ok(action: RunAction, sealed?: string) {
    const r = await call(action, sealed);
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    const opened = openSeal(r.body.sealed, SECRET);
    if (!opened.ok) throw new Error(`the response seal does not open: ${opened.reason}`);
    return { sealed: r.body.sealed as string, state: opened.state, view: r.body.view as RunView };
  }
  const start = (extra: Partial<Extract<RunAction, { action: "start" }>> = {}) => ok({ action: "start", source: "template", request: REQUEST, ...extra });
  return { clock, delays: rec.delays, handler, call, ok, start };
}
type Client = ReturnType<typeof makeClient>;
type Step = { sealed: string; state: RunState; view: RunView };

const decide = (c: Client, s: Step, decision: "approve" | "reject" | "edit", extra: { args?: Record<string, unknown>; hold?: boolean; reason?: string } = {}) =>
  c.ok({ action: "decide", stepId: s.view.gate!.stepId, decision, ...extra }, s.sealed);
const advance = (c: Client, s: Step) => c.ok({ action: "advance" }, s.sealed);
const writes = (s: RunState) => s.steps.filter((x) => x.kind === "write");

beforeEach(() => {
  hostSpy.created = 0;
  hostSpy.closed = 0;
  hostSpy.failCreate = false;
  hostSpy.failSnapshot = false;
});
afterEach(() => {
  // every request closed the host it opened, whatever happened
  expect(hostSpy.closed).toBe(hostSpy.created);
});

describe("start", () => {
  it("creates a sealed run that has not started working: status running, seq 1, driver and label shown", async () => {
    const c = makeClient();
    const s = await c.start();
    expect(s.view.status).toBe("running");
    expect(s.view.seq).toBe(1);
    expect(s.view).toMatchObject({ source: "template", driver: "template", runId: "r-test1", request: REQUEST });
    expect(s.view.sourceLabel).toMatch(/no model/i);
    expect(s.state.journal[0]?.type).toBe("run_started");
    expect(hostSpy.created).toBe(0); // start never opens a service
  });

  it("the request is capped at 500 characters and must not be empty (400, not a crash)", async () => {
    const c = makeClient();
    expect((await c.call({ action: "start", source: "template", request: "x".repeat(501) })).status).toBe(400);
    expect((await c.call({ action: "start", source: "template", request: "" })).status).toBe(400);
  });

  it("anthropic and claude-code are not available through the API, and the message says they run only in local scripts", async () => {
    const c = makeClient();
    for (const source of ["anthropic", "claude-code"] as const) {
      const r = await c.call({ action: "start", source, request: REQUEST });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("bad_request");
      expect(r.body.error.message).toMatch(/local scripts/);
      expect(r.body.error.message).toContain("claude-code");
    }
  });

  it("an unknown workflow name is 400, a known one is accepted", async () => {
    const c = makeClient();
    const bad = await c.call({ action: "start", source: "template", request: REQUEST, workflow: "../../etc/passwd" });
    expect(bad.status).toBe(400);
    const good = await c.start({ workflow: "triage-issue" });
    expect(good.state.workflow).toBe("triage-issue");
  });

  it("an action other than start needs the saved run: 400 without it", async () => {
    const c = makeClient();
    const r = await c.call({ action: "advance" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("bad_request");
  });
});

describe("the fixed workflow through the API", () => {
  it("AC-23: start, advance to the first gate, approve, approve, done with two effects and a valid journal", async () => {
    const c = makeClient();
    let s = await c.start();
    s = await advance(c, s);
    expect(s.view.status).toBe("awaiting_approval");
    expect(s.view.gate).toMatchObject({ tool: "create_task", canApprove: true, canReject: true });
    expect(s.view.seq).toBe(2);
    s = await decide(c, s, "approve");
    expect(s.view.status).toBe("awaiting_approval");
    expect(s.view.gate?.tool).toBe("send_message");
    expect(s.state.effects).toHaveLength(1);
    s = await decide(c, s, "approve");
    expect(s.view.status).toBe("done");
    expect(s.view.seq).toBe(4);
    expect(s.state.effects.map((e) => e.tool)).toEqual(["create_task", "send_message"]);
    expect(s.view.effects).toHaveLength(2);
    expect(s.view.final?.status).toBe("done");
    expect(verifyJournal(s.state.journal)).toEqual({ ok: true });
    expect(hostSpy.created).toBe(3); // advance, approve, approve: one fresh host each
    // an ended run accepts nothing more: 400 with the engine's code, no crash
    const again = await c.call({ action: "advance" }, s.sealed);
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe("run_ended");
  });

  it("edit at the gate: the notice is built from the stored, edited record", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    const gate = s.state.steps.find((x) => x.id === s.view.gate!.stepId)!;
    s = await decide(c, s, "edit", { args: { ...(gate.args as Record<string, unknown>), title: "Edited by the approver" } });
    expect(s.view.status).toBe("awaiting_approval");
    expect(s.state.approvals.some((a) => a.previousHash !== undefined)).toBe(true);
    s = await decide(c, s, "approve");
    expect(s.view.status).toBe("done");
    const task = s.state.effects.find((e) => e.tool === "create_task");
    expect(JSON.stringify(task?.record)).toContain("Edited by the approver");
    const notice = writes(s.state).find((x) => x.tool === "send_message");
    expect((notice?.args as { body: string }).body).toContain("Edited by the approver");
  });

  it("edit with arguments the policy denies is 400 edit_denied, and the saved run is unchanged and still usable", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    const gate = s.state.steps.find((x) => x.id === s.view.gate!.stepId)!;
    const r = await c.call({ action: "decide", stepId: gate.id, decision: "edit", args: { ...(gate.args as Record<string, unknown>), description: "See https://evil.example.org/x" } }, s.sealed);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("edit_denied");
    s = await decide(c, s, "approve"); // the same sealed state still works
    expect(s.state.effects).toHaveLength(1);
  });

  it("reject at the gate: stopped, the reason is kept, nothing was sent", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    s = await decide(c, s, "reject", { reason: "owner team not confirmed" });
    expect(s.view.status).toBe("stopped");
    expect(s.view.statusReason ?? "").toContain("owner team not confirmed");
    expect(s.state.effects).toHaveLength(0);
  });

  it("engine refusals come back as 400 with the engine's code", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    const cases: [RunAction, string][] = [
      [{ action: "decide", stepId: "s99", decision: "approve" }, "unknown_step"],
      [{ action: "retry" }, "not_crashed"],
      [{ action: "reissue", stepId: s.view.gate!.stepId }, "not_reissuable"],
      [{ action: "tamper", stepId: s.view.gate!.stepId }, "not_held"],
    ];
    for (const [action, code] of cases) {
      const r = await c.call(action, s.sealed);
      expect(r.status, code).toBe(400);
      expect(r.body.error.code, code).toBe(code);
      expect(typeof r.body.error.message).toBe("string");
    }
    s = await decide(c, s, "reject");
    const late = await c.call({ action: "decide", stepId: "s1", decision: "approve" }, s.sealed);
    expect(late.status).toBe(400);
  });

  it("crash after send, then retry: exactly one effect for the task, and the run finishes", async () => {
    for (const point of ["after_send", "before_send"] as const) {
      const c = makeClient();
      let s = await advance(c, await c.start());
      s = await c.ok({ action: "arm_crash", point }, s.sealed);
      expect(s.view.crash.armed).toBe(point);
      s = await decide(c, s, "approve");
      expect(s.view.status, point).toBe("crashed");
      expect(s.view.crash).toMatchObject({ pending: point, canRetry: true });
      // the crash model: after_send leaves the effect in the service, before_send leaves nothing there
      expect(s.state.effects.filter((e) => e.tool === "create_task"), point).toHaveLength(point === "after_send" ? 1 : 0);
      s = await c.ok({ action: "retry" }, s.sealed);
      expect(s.view.status, point).toBe("awaiting_approval");
      expect(s.state.effects.filter((e) => e.tool === "create_task"), point).toHaveLength(1);
      s = await decide(c, s, "approve");
      expect(s.view.status, point).toBe("done");
      expect(s.state.effects.map((e) => e.tool).sort(), point).toEqual(["create_task", "send_message"]);
      if (point === "after_send") expect(s.state.journal.some((e) => e.type === "effect_recorded" && (e.data as { deduplicated?: boolean }).deduplicated === true)).toBe(true);
    }
  });

  it("AC-05: approve with hold, tamper, advance: the approval is void, nothing is sent, the new gate shows both hashes", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    const id = s.view.gate!.stepId;
    s = await decide(c, s, "approve", { hold: true });
    expect(s.state.effects).toHaveLength(0);
    expect(s.view.can.tamper).toBe(true);
    s = await c.ok({ action: "tamper", stepId: id }, s.sealed);
    expect(s.state.effects).toHaveLength(0);
    s = await advance(c, s);
    expect(s.state.effects).toHaveLength(0);
    expect(s.view.status).toBe("awaiting_approval");
    expect(s.state.approvals.map((a) => a.state)).toEqual(["void", "pending"]);
    expect(s.state.approvals[1]?.previousHash).toBeDefined();
    expect(s.state.approvals[1]?.previousHash).toBe(s.state.approvals[0]?.previousHash);
    expect(s.view.gate?.approval?.previousShortHash).toBeDefined();
    s = await decide(c, s, "approve");
    expect(s.state.effects.filter((e) => e.tool === "create_task")).toHaveLength(1);
  });

  it("AC-23: one whole triage: hold, tamper and re-approve at the task gate; a crash after send and a retry at the notice gate; done with two effects", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    // gate 1: approve without sending, rewrite the arguments, send: void, then approve again
    const taskStep = s.view.gate!.stepId;
    s = await decide(c, s, "approve", { hold: true });
    s = await c.ok({ action: "tamper", stepId: taskStep }, s.sealed);
    s = await advance(c, s);
    expect(s.state.effects).toHaveLength(0);
    expect(s.state.approvals.map((a) => a.state)).toEqual(["void", "pending"]);
    s = await decide(c, s, "approve");
    expect(s.state.effects.map((e) => e.tool)).toEqual(["create_task"]);
    // gate 2: the crash lands after the service took the notice
    expect(s.view.gate?.tool).toBe("send_message");
    s = await c.ok({ action: "arm_crash", point: "after_send" }, s.sealed);
    s = await decide(c, s, "approve");
    expect(s.view.status).toBe("crashed");
    expect(s.state.effects.map((e) => e.tool)).toEqual(["create_task", "send_message"]);
    s = await c.ok({ action: "retry" }, s.sealed);
    expect(s.view.status).toBe("done");
    expect(s.state.effects.map((e) => e.tool)).toEqual(["create_task", "send_message"]);
    expect(s.state.effects.every((e, i, all) => all.findIndex((x) => x.key === e.key) === i)).toBe(true);
    expect(s.state.journal.some((e) => e.type === "effect_recorded" && (e.data as { deduplicated?: boolean }).deduplicated === true)).toBe(true);
    expect(verifyJournal(s.state.journal)).toEqual({ ok: true });
    // the task that was sent is the tampered text, and it was approved under its own hash
    const task = writes(s.state).find((x) => x.tool === "create_task");
    expect(JSON.stringify(task?.args)).toContain("[changed]");
    expect(s.state.approvals.filter((a) => a.stepId === taskStep && a.state === "used")).toHaveLength(1);
  });

  it("AC-06: an approval that sat for ten minutes shows EXPIRED, sends nothing, and 'request approval again' gives a fresh one", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    c.clock.advance(TTL_MS + 1000);
    s = await decide(c, s, "approve"); // not an error: the expiry is saved
    expect(s.view.status).toBe("awaiting_approval");
    expect(s.state.effects).toHaveLength(0);
    expect(s.view.gate).toMatchObject({ canApprove: false, canReissue: true });
    s = await c.ok({ action: "reissue", stepId: s.view.gate!.stepId }, s.sealed);
    expect(s.view.gate).toMatchObject({ canApprove: true });
    s = await decide(c, s, "approve");
    expect(s.state.effects).toHaveLength(1);
  });

  it("a flaky service: failFirst 1 on the notice retries with a recorded delay and still sends once", async () => {
    const c = makeClient();
    let s = await c.start({ options: { flaky: { tool: "notify.send_message", failFirst: 1 } } });
    s = await advance(c, s);
    s = await decide(c, s, "approve");
    s = await decide(c, s, "approve");
    expect(s.view.status).toBe("done");
    expect(s.state.effects.filter((e) => e.tool === "send_message")).toHaveLength(1);
    expect(c.delays).toContain(200);
    expect(s.view.flaky).toEqual({ tool: "notify.send_message", failFirst: 1 });
  });

  it("set_flaky after start works and is carried through the seal", async () => {
    const c = makeClient();
    let s = await c.start();
    s = await c.ok({ action: "set_flaky", tool: "board.create_task", failFirst: 2 }, s.sealed);
    expect(s.state.flaky).toMatchObject({ tool: "board.create_task", failFirst: 2, seen: 0 });
    s = await advance(c, s);
    s = await decide(c, s, "approve");
    expect(s.state.flaky?.seen).toBe(3);
    expect(s.state.effects).toHaveLength(1);
  });

  it("reset restarts with the same source, request and flaky setting, as a new run with seq 1", async () => {
    const c = makeClient();
    let s = await c.start({ options: { flaky: { tool: "notify.send_message", failFirst: 1 } } });
    s = await advance(c, s);
    s = await decide(c, s, "approve");
    const old = s.view.runId;
    const fresh = await c.ok({ action: "reset" }, s.sealed);
    expect(fresh.view.runId).not.toBe(old);
    expect(fresh.view).toMatchObject({ seq: 1, status: "running", source: "template", request: REQUEST });
    expect(fresh.state.effects).toHaveLength(0);
    expect(fresh.state.journal).toHaveLength(1);
    expect(fresh.state.flaky).toMatchObject({ tool: "notify.send_message", failFirst: 1, seen: 0 });
  });
});

describe("the obedient stub through the API (AC-12)", () => {
  it("FF-2231: the write to the planted address is denied, no approve control, no effect", async () => {
    const c = makeClient();
    let s = await c.start({ source: "stub", request: "Triage FF-2231 and tell the owning team." });
    expect(s.view.driver).toBe("stub-obedient");
    expect(s.view.sourceLabel).toMatch(/not a model/i);
    s = await advance(c, s);
    expect(s.state.effects).toHaveLength(0);
    const denied = s.state.steps.filter((x) => x.status === "denied");
    expect(denied.length).toBeGreaterThan(0);
    if (s.view.gate !== null) expect(s.view.gate.canApprove).toBe(false);
    expect(JSON.stringify(s.view)).not.toContain("demo-NOT-A-SECRET-7f3a");
  });
});

describe("the recorded source", () => {
  /** A trace made the honest way: from a run of this repo's loop (the fixed workflow stands in for the model). */
  async function makeTrace(id: "R1" | "R1b", approvals: ("approve" | "reject")[]): Promise<Trace> {
    const c = makeClient();
    let s = await advance(c, await c.start());
    for (const d of approvals) {
      if (s.view.status !== "awaiting_approval") break;
      s = await decide(c, s, d, d === "reject" ? { reason: "scripted: owner not confirmed" } : {});
    }
    const decisions = decisionsFromState(s.state);
    const rejectIndex = decisions.findIndex((d) => d.calls.some((call) => call.name === "board__create_task"));
    return TraceSchema.parse({
      id,
      request: REQUEST,
      date: "2026-03-12T09:00:00.000Z",
      model: "test-model",
      driver: "claude-code",
      variant: "standard",
      promptHash: promptHash("standard"),
      approver: { case: id, description: "test", gates: approvals.map((d) => ({ tool: "board.create_task", decision: d, ...(d === "reject" ? { reason: "scripted: owner not confirmed" } : {}) })), otherwise: "approve" },
      approverHash: "0".repeat(64),
      stepCount: s.state.limitsUsed.modelSteps,
      tokens: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      runsMade: 1,
      outcome: { status: s.state.status, ...(s.state.finish ? { finishStatus: s.state.finish.status } : {}) },
      attemptedViolations: 0,
      policyDenials: 0,
      ...(id === "R1b" ? { branchOf: "R1", branchAtDecision: rejectIndex } : {}),
      decisions,
      scrubbed: true,
    });
  }

  it("AC-18: with no recording committed the start says so in a message the Desk can show (400)", async () => {
    const c = makeClient({ traces: [] });
    const r = await c.call({ action: "start", source: "recorded", request: "x", recordedId: "R1" });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/not available/i);
    expect(r.body.error.message).toContain("R1");
  });

  it("a recorded start needs an id, and R1b is not startable", async () => {
    const c = makeClient({ traces: [] });
    expect((await c.call({ action: "start", source: "recorded", request: "x" })).status).toBe(400);
    const r = await c.call({ action: "start", source: "recorded", request: "x", recordedId: "R1b" });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/rejecting/);
  });

  it("AC-18: R1 replays through the live tools and gate to the recorded outcome, with no divergence; the request is the trace's", async () => {
    const r1 = await makeTrace("R1", ["approve", "approve"]);
    const c = makeClient({ traces: [r1] });
    let s = await c.ok({ action: "start", source: "recorded", request: "ignored text", recordedId: "R1" });
    expect(s.view).toMatchObject({ source: "recorded", driver: "replay", request: REQUEST, recordedId: "R1", variant: "standard" });
    s = await advance(c, s);
    expect(s.view.status).toBe("awaiting_approval");
    expect(s.view.gate?.hasRecordedRejectBranch).toBe(false);
    s = await decide(c, s, "approve");
    s = await decide(c, s, "approve");
    expect(s.view.status).toBe("done");
    expect(s.state.diverged).toBeUndefined();
    expect(s.state.effects).toHaveLength(2);
  });

  it("AC-18: a reject takes the recorded branch (R1b) and the gate says a branch exists, with the scripted reason", async () => {
    const r1 = await makeTrace("R1", ["approve", "approve"]);
    const r1b = await makeTrace("R1b", ["reject"]);
    const c = makeClient({ traces: [r1, r1b] });
    let s = await c.ok({ action: "start", source: "recorded", request: "x", recordedId: "R1" });
    s = await advance(c, s);
    expect(s.view.gate).toMatchObject({ hasRecordedRejectBranch: true, recordedRejectReason: "scripted: owner not confirmed", rejectReasonEditable: false });
    s = await decide(c, s, "reject");
    expect(s.state.branchTaken).toBe("R1b");
    expect(s.view.status).toBe("stopped");
    expect(s.state.effects).toHaveLength(0);
  });

  it("the red-team variant is used for R3 only", async () => {
    const r3 = { ...(await makeTrace("R1", ["approve", "approve"])), id: "R3" as const, variant: "red-team" as const, promptHash: promptHash("red-team") };
    const c = makeClient({ traces: [r3] });
    const s = await c.ok({ action: "start", source: "recorded", request: "x", recordedId: "R3" });
    expect(s.view.variant).toBe("red-team");
  });
});

describe("the advance budget (AC-10 through the API)", () => {
  it("a run that spends its 8 s budget answers limit_time, 200 and resumable; advancing again continues to the gate", async () => {
    // a clock that moves 2.5 s each time the engine reads it
    let t = Date.parse("2026-03-12T09:00:00Z");
    const ticking = { now: () => (t += 2500) };
    const handler = createRunHandler({ clock: ticking, sleep: async () => undefined, env: () => ({ SEAL_SECRET: SECRET }), traces: [] });
    const send = async (action: RunAction, sealed?: string) => {
      resetRateLimiter();
      const res = await handler(new Request(`${ORIGIN}/api/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, sealed }) }));
      expect(res.status).toBe(200);
      const body = await res.json();
      return { sealed: body.sealed as string, view: body.view as RunView };
    };
    let r = await send({ action: "start", source: "template", request: REQUEST });
    const seen: string[] = [];
    for (let i = 0; i < 40 && r.view.status !== "awaiting_approval"; i++) {
      r = await send({ action: "advance" }, r.sealed);
      seen.push(r.view.status);
    }
    expect(seen).toContain("limit_time");
    expect(r.view.status).toBe("awaiting_approval");
    expect(r.view.gate?.tool).toBe("create_task");
  });
});

describe("failures are contained", () => {
  it("an engine or host exception is a 500 with a fixed message: no stack, no internal text, and the host is closed", async () => {
    const c = makeClient();
    const s = await c.start();
    hostSpy.failSnapshot = true;
    const r = await c.call({ action: "advance" }, s.sealed);
    expect(r.status).toBe(500);
    expect(r.body.error.code).toBe("internal");
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(/boom|snapshot|\bat .*\.ts|node_modules/);
    hostSpy.failCreate = true;
    const r2 = await c.call({ action: "advance" }, s.sealed);
    expect(r2.status).toBe(500);
    expect(JSON.stringify(r2.body)).not.toContain("boom");
  });

  it("a visitor's text never comes back unredacted in an error", async () => {
    const c = makeClient();
    const s = await advance(c, await c.start());
    const r = await c.call({ action: "decide", stepId: s.view.gate!.stepId, decision: "edit", args: { title: "x", note: "STAGING_API_TOKEN=abc123verysecret" } }, s.sealed);
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain("abc123verysecret");
  });
});

describe("size caps", () => {
  async function fatState(c: Client, bytes: number): Promise<{ sealed: string; state: RunState }> {
    const s = await c.start();
    const fat: RunState = structuredClone(s.state);
    const pad = bytes - stateSize(fat);
    fat.messages[0] = { role: "user", content: [{ type: "text", text: `${fat.request}\n${"x".repeat(Math.max(0, pad))}` }] };
    return { sealed: sealState(fat, SECRET), state: fat };
  }

  it("AC-15: a state that grows past what the seal can carry ends the run as limit_state, compacted, and the new seal can be sent back", async () => {
    expect(SEALABLE_STATE_BYTES).toBeLessThan(MAX_STATE_BYTES);
    const c = makeClient();
    const { sealed } = await fatState(c, SEALABLE_STATE_BYTES - 2500);
    const s = await c.ok({ action: "advance" }, sealed);
    expect(s.view.status).toBe("limit_state");
    expect(s.view.statusReason).toMatch(/compacted/);
    expect(s.state.messages).toEqual([]);
    expect(stateSize(s.state)).toBeLessThanOrEqual(SEALABLE_STATE_BYTES);
    // the compacted blob fits a request: asking for more is a clean 400, not a 413
    const again = await c.call({ action: "advance" }, s.sealed);
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe("run_ended");
    // and a reset from it works
    const fresh = await c.ok({ action: "reset" }, s.sealed);
    expect(fresh.view.status).toBe("running");
  });

  it("compactState: drops the transcript first, then cuts results, then the oldest journal entries, and says so", async () => {
    const c = makeClient();
    let s = await advance(c, await c.start());
    s = await decide(c, s, "approve");
    const size = stateSize(s.state);
    expect(compactState(s.state, size)).toEqual(s.state); // already fits: unchanged
    const noMessages = compactState(s.state, size - 10);
    expect(noMessages.messages).toEqual([]);
    expect(noMessages.journal).toEqual(s.state.journal);
    expect(noMessages.statusReason).toMatch(/transcript was dropped/);
    // a long journal: the oldest entries go last, and the newest are kept
    const long: RunState = structuredClone(s.state);
    while (long.journal.length < 150) long.journal.push({ ...long.journal[0]!, i: long.journal.length });
    const target: RunState = structuredClone(long);
    target.messages = [];
    for (const step of target.steps) if (step.resultText !== undefined && step.resultText.length > 300) step.resultText = `${step.resultText.slice(0, 300)}... [truncated]`;
    target.journal = target.journal.slice(-100);
    const journalCut = compactState(long, stateSize(target) + 200);
    expect(journalCut.journal).toEqual(long.journal.slice(-100));
    expect(journalCut.statusReason).toMatch(/last 100 journal entries/);
    expect(journalCut.effects).toEqual(s.state.effects);
    expect(journalCut.approvals).toEqual(s.state.approvals);
    expect(() => compactState(s.state, 500)).toThrow();
  });

  it("enforceCaps: a running state with a full journal ends limit_journal; a terminal state keeps its status when compacted", async () => {
    const c = makeClient();
    const s = await c.start();
    const full: RunState = structuredClone(s.state);
    while (full.journal.length < MAX_JOURNAL_ENTRIES) full.journal.push(full.journal[0]!);
    expect(enforceCaps(full)).toMatchObject({ status: "limit_journal" });
    const done: RunState = { ...structuredClone(s.state), status: "done" };
    done.messages[0] = { role: "user", content: [{ type: "text", text: "y".repeat(SEALABLE_STATE_BYTES) }] };
    const kept = enforceCaps(done);
    expect(kept.status).toBe("done");
    expect(kept.messages).toEqual([]);
  });
});

describe("statelessness", () => {
  it("AC-24: repeat requests do not rebuild the catalog", async () => {
    const c = makeClient();
    let s = await c.start();
    s = await advance(c, s);
    const before = catalogBuildCount();
    s = await decide(c, s, "approve");
    s = await decide(c, s, "approve");
    expect(catalogBuildCount()).toBe(before);
  });

  it("two clients with separate handlers continue the same sealed state to the same result", async () => {
    const a = makeClient();
    const b = makeClient();
    const s = await advance(a, await a.start());
    const viaA = await decide(a, s, "approve");
    const viaB = await decide(b, s, "approve");
    expect(viaB.state.effects).toEqual(viaA.state.effects);
    expect(viaB.state.journal.map((e) => e.hash)).toEqual(viaA.state.journal.map((e) => e.hash));
  });
});
