import { afterEach, describe, expect, it } from "vitest";
import type { RunAction } from "../../src/domain/api.ts";
import type { RunView } from "../../src/domain/view.ts";
import type { RunResult } from "../../components/api-client.ts";
import {
  FALLBACK_NOTICE,
  MAX_ADVANCES,
  STORAGE_KEY,
  availableSources,
  busyMessageFor,
  clearSaved,
  defaultSource,
  deskReducer,
  initialState,
  isRecordingMissing,
  journalDownload,
  loadSaved,
  parseJournalText,
  parseSaved,
  runSequence,
  runStart,
  safeSessionStorage,
  saveState,
  shiftRemaining,
  toStartAction,
} from "../../components/desk-state.ts";
import type { DeskAction, DeskState, RecordingInfo, SequenceDeps, StorageLike } from "../../components/desk-state.ts";
import { awaitingGate, approvedHeld, done } from "./fixtures.ts";

const ALL: RecordingInfo[] = [
  { id: "R1" },
  { id: "R2" },
  { id: "R3" },
  { id: "R4" },
];

const withStatus = (view: RunView, status: RunView["status"], over: Partial<RunView> = {}): RunView => ({ ...view, status, ...over });

class FakeStorage implements StorageLike {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}

/** Scripted server: answers each post from the list, records the actions and the sealed blob each one carried. */
function harness(answers: Array<RunResult>) {
  const posts: Array<{ action: RunAction; sealed: string | undefined }> = [];
  const events: DeskAction[] = [];
  let n = 0;
  const deps: SequenceDeps = {
    post: async (action, sealed) => {
      posts.push({ action, sealed });
      return answers[Math.min(n++, answers.length - 1)];
    },
    dispatch: (a) => events.push(a),
    now: () => 1000,
  };
  return { deps, posts, events };
}
const okRes = (view: RunView, sealed: string): RunResult => ({ ok: true, response: { sealed, view } });

describe("sources", () => {
  it("defaults to Recorded R1 when R1 is available, else the fixed workflow", () => {
    expect(defaultSource(ALL)).toBe("R1");
    expect(defaultSource([{ id: "R2" }])).toBe("template");
    expect(defaultSource([])).toBe("template");
    expect(initialState([]).request).toBe("latest P2");
  });

  it("offers only the recordings the build has, and always the two live sources", () => {
    expect(availableSources([{ id: "R1" }, { id: "R3" }])).toEqual(["R1", "R3", "template", "stub"]);
    expect(availableSources([])).toEqual(["template", "stub"]);
  });
});

describe("toStartAction", () => {
  it("maps each source to a start action; fixed requests ignore the box", () => {
    expect(toStartAction("R2", "ignored")).toMatchObject({ action: "start", source: "recorded", recordedId: "R2", request: "Triage FF-2231 and tell the owning team." });
    expect(toStartAction("template", "  FF-2214 ")).toEqual({ action: "start", source: "template", request: "FF-2214" });
    expect(toStartAction("stub", "x")).toMatchObject({ source: "stub", request: "Triage FF-2231 and tell the owning team." });
    expect(toStartAction("template", "x".repeat(900)).action === "start" && (toStartAction("template", "x".repeat(900)) as { request: string }).request.length).toBe(500);
  });
});

describe("reducer", () => {
  const fresh = (): DeskState => initialState(ALL);

  it("selecting a source swaps the request text; a recording's request is fixed", () => {
    const s = deskReducer(fresh(), { type: "select_source", id: "template" });
    expect(s.source).toBe("template");
    expect(s.request).toBe("latest P2");
    const typed = deskReducer(s, { type: "set_request", text: "FF-2214" });
    expect(typed.request).toBe("FF-2214");
    expect(deskReducer(typed, { type: "select_source", id: "template" })).toBe(typed);
    expect(deskReducer(typed, { type: "select_source", id: "R2" }).request).toBe("Triage FF-2231 and tell the owning team.");
  });

  it("begin sets busy and clears the error; progress replaces the view; end clears busy", () => {
    let s = deskReducer({ ...fresh(), error: { code: "offline" } }, { type: "begin", message: "Running reads..." });
    expect(s).toMatchObject({ busy: true, busyMessage: "Running reads...", error: null });
    s = deskReducer(s, { type: "progress", sealed: "b1", view: awaitingGate, at: 5 });
    expect(s).toMatchObject({ sealed: "b1", view: awaitingGate, viewAt: 5, busy: true });
    s = deskReducer(s, { type: "end" });
    expect(s.busy).toBe(false);
  });

  it("AC-23: a failure keeps the last view and sealed blob so the visitor can retry", () => {
    let s = deskReducer(fresh(), { type: "progress", sealed: "b1", view: awaitingGate, at: 5 });
    s = deskReducer(s, { type: "begin", message: "x" });
    s = deskReducer(s, { type: "fail", error: { code: "offline" } });
    expect(s.view).toBe(awaitingGate);
    expect(s.sealed).toBe("b1");
    expect(s.busy).toBe(false);
    expect(s.error).toEqual({ code: "offline" });
  });

  it("a refused start clears the run on screen, because it is not the one asked for", () => {
    let s = deskReducer(fresh(), { type: "progress", sealed: "b1", view: awaitingGate, at: 5 });
    s = deskReducer(s, { type: "fail", error: { code: "bad_request" }, refusedStart: true });
    expect(s.view).toBeNull();
    expect(s.sealed).toBeNull();
    expect(s.viewAt).toBeNull();
    expect(s.verify).toBeNull();
    expect(s.error).toEqual({ code: "bad_request" });
  });

  it("a verify result is remembered with its first bad index; a new run clears it", () => {
    let s = deskReducer(fresh(), { type: "progress", sealed: "b1", view: awaitingGate, at: 1 });
    s = deskReducer(s, { type: "verify_result", result: { ok: false, firstBadIndex: 4, reason: "broken" } });
    expect(s.firstBadIndex).toBe(4);
    s = deskReducer(s, { type: "progress", sealed: "b2", view: withStatus(awaitingGate, "awaiting_approval"), at: 2 });
    expect(s.firstBadIndex).toBe(4); // same run: the pasted text is still the one that was checked
    s = deskReducer(s, { type: "progress", sealed: "b3", view: { ...awaitingGate, runId: "r-other" }, at: 3 });
    expect(s.verify).toBeNull();
    expect(s.firstBadIndex).toBeUndefined();
    s = deskReducer(s, { type: "verify_result", result: { ok: true } });
    expect(s.firstBadIndex).toBeUndefined();
  });

  it("reset forgets the run but keeps the chosen source", () => {
    let s = deskReducer(fresh(), { type: "select_source", id: "stub" });
    s = deskReducer(s, { type: "progress", sealed: "b1", view: awaitingGate, at: 1 });
    s = deskReducer(s, { type: "fail", error: { code: "bad_seal" } });
    s = deskReducer(s, { type: "reset" });
    expect(s).toMatchObject({ view: null, sealed: null, error: null, verify: null, busy: false, source: "stub" });
  });

  it("fallback switches to the fixed workflow with a notice", () => {
    const s = deskReducer(fresh(), { type: "fallback", source: "template", notice: FALLBACK_NOTICE });
    expect(s).toMatchObject({ source: "template", request: "latest P2", notice: FALLBACK_NOTICE });
    expect(deskReducer(s, { type: "select_source", id: "stub" }).notice).toBeNull();
  });

  it("hydrate restores the saved run and subtracts the time spent away from the countdown", () => {
    const saved = { v: 1 as const, source: "R1" as const, request: "r", sealed: "b9", view: awaitingGate, savedAt: 10_000 };
    const s = deskReducer(fresh(), { type: "hydrate", saved, now: 70_000 });
    expect(s.restored).toBe(true);
    expect(s.sealed).toBe("b9");
    expect(s.viewAt).toBe(10_000);
    expect(s.view?.gate?.approval?.remainingMs).toBe(awaitingGate.gate!.approval!.remainingMs! - 60_000);
    expect(s.view?.approvals[0].remainingMs).toBe(awaitingGate.approvals[0].remainingMs! - 60_000);
  });
});

describe("shiftRemaining", () => {
  it("never goes below zero, never touches approvals without a countdown, never mutates", () => {
    const before = JSON.stringify(awaitingGate);
    const late = shiftRemaining(awaitingGate, 10 * 60_000);
    expect(late.gate?.approval?.remainingMs).toBe(0);
    expect(JSON.stringify(awaitingGate)).toBe(before);
    expect(shiftRemaining(done, 5000)).toEqual(done);
    expect(shiftRemaining(awaitingGate, 0)).toBe(awaitingGate);
    expect(shiftRemaining(awaitingGate, -50)).toBe(awaitingGate);
  });
});

describe("saved state (sessionStorage)", () => {
  const state = { source: "R1" as const, request: "r", sealed: "blob", view: awaitingGate, viewAt: 123 };

  it("round trips the sealed blob, the view, the source and the time the view arrived", () => {
    const st = new FakeStorage();
    expect(saveState(st, state, 999)).toBe(true);
    const back = loadSaved(st);
    expect(back).toMatchObject({ v: 1, source: "R1", request: "r", sealed: "blob", savedAt: 123 });
    expect(back?.view?.runId).toBe(awaitingGate.runId);
  });

  it("stores only the source when there is no run, and clearSaved removes the key", () => {
    const st = new FakeStorage();
    saveState(st, { ...state, sealed: null, view: null, viewAt: null }, 50);
    expect(loadSaved(st)).toMatchObject({ source: "R1", sealed: null, view: null, savedAt: 50 });
    clearSaved(st);
    expect(st.data.has(STORAGE_KEY)).toBe(false);
    expect(loadSaved(st)).toBeNull();
  });

  it("AC-22: every access is guarded (private mode, storage that throws, a null storage)", () => {
    const boom: StorageLike = {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
      removeItem() {
        throw new Error("SecurityError");
      },
    };
    expect(loadSaved(boom)).toBeNull();
    expect(saveState(boom, state, 1)).toBe(false);
    expect(() => clearSaved(boom)).not.toThrow();
    expect(loadSaved(null)).toBeNull();
    expect(saveState(null, state, 1)).toBe(false);
    expect(() => clearSaved(null)).not.toThrow();
  });

  it("a full quota keeps the chosen source and drops the run", () => {
    const st = new FakeStorage();
    let first = true;
    const small: StorageLike = {
      getItem: (k) => st.getItem(k),
      removeItem: (k) => st.removeItem(k),
      setItem: (k, v) => {
        if (first) {
          first = false;
          throw new Error("QuotaExceededError");
        }
        st.setItem(k, v);
      },
    };
    expect(saveState(small, state, 1)).toBe(false);
    expect(loadSaved(st)).toMatchObject({ source: "R1", sealed: null, view: null });
  });

  it("rejects corrupt or foreign saved text", () => {
    expect(parseSaved(null)).toBeNull();
    expect(parseSaved("not json")).toBeNull();
    expect(parseSaved("[]")).toBeNull();
    expect(parseSaved(JSON.stringify({ v: 2, source: "R1", request: "", sealed: null, view: null, savedAt: 1 }))).toBeNull();
    expect(parseSaved(JSON.stringify({ v: 1, source: "R9", request: "", sealed: null, view: null, savedAt: 1 }))).toBeNull();
    expect(parseSaved(JSON.stringify({ v: 1, source: "R1", request: "", sealed: null, view: { runId: "r" }, savedAt: 1 }))).toBeNull();
    expect(parseSaved(JSON.stringify({ v: 1, source: "R1", request: "", sealed: 5, view: null, savedAt: 1 }))).toBeNull();
  });

  it("a view without a sealed blob cannot be continued: the run is dropped, the source kept", () => {
    const text = JSON.stringify({ v: 1, source: "R2", request: "q", sealed: null, view: awaitingGate, savedAt: 7 });
    expect(parseSaved(text)).toEqual({ v: 1, source: "R2", request: "q", sealed: null, view: null, savedAt: 7 });
  });

  describe("safeSessionStorage", () => {
    const g = globalThis as { window?: unknown };
    afterEach(() => {
      delete g.window;
    });

    it("is null where there is no window (server render)", () => {
      expect(safeSessionStorage()).toBeNull();
    });

    it("is null when reading window.sessionStorage throws (storage blocked)", () => {
      g.window = {
        get sessionStorage(): Storage {
          throw new DOMException("denied", "SecurityError");
        },
      };
      expect(safeSessionStorage()).toBeNull();
    });

    it("returns the storage when the browser gives one", () => {
      const st = new FakeStorage();
      g.window = { sessionStorage: st };
      expect(safeSessionStorage()).toBe(st);
    });
  });
});

describe("runSequence", () => {
  const running = withStatus(awaitingGate, "running", { gate: null, can: { advance: true, retry: false, reset: true, tamper: false } });
  const paused = withStatus(awaitingGate, "limit_time", { gate: null });
  const actionsOf = (h: ReturnType<typeof harness>) => h.posts.map((p) => p.action.action);

  it("AC-23: Run is start then advance, carrying the newest sealed blob each time", async () => {
    const h = harness([okRes(running, "b1"), okRes(awaitingGate, "b2")]);
    const out = await runSequence(h.deps, toStartAction("template", "latest P2"), undefined, "after_start");
    expect(actionsOf(h)).toEqual(["start", "advance"]);
    expect(h.posts.map((p) => p.sealed)).toEqual([undefined, "b1"]);
    expect(out.ok).toBe(true);
    expect(out.view?.status).toBe("awaiting_approval");
    expect(out.sealed).toBe("b2");
    const progress = h.events.filter((e) => e.type === "progress");
    expect(progress).toHaveLength(2);
    expect(h.events.at(-1)).toEqual({ type: "end" });
    expect(h.events[0]).toEqual({ type: "begin", message: "Running reads..." });
  });

  it("repeats advance while the status is limit_time, so the visitor never sees a stall", async () => {
    const h = harness([okRes(running, "b1"), okRes(paused, "b2"), okRes(paused, "b3"), okRes(awaitingGate, "b4")]);
    const out = await runSequence(h.deps, toStartAction("stub", ""), undefined, "after_start");
    expect(actionsOf(h)).toEqual(["start", "advance", "advance", "advance"]);
    expect(out.view?.status).toBe("awaiting_approval");
    expect(h.posts.map((p) => p.sealed)).toEqual([undefined, "b1", "b2", "b3"]);
  });

  it(`stops after ${MAX_ADVANCES} advances if the time budget keeps running out (Continue stays available)`, async () => {
    const h = harness([okRes(running, "b0"), okRes(paused, "b1")]);
    const out = await runSequence(h.deps, toStartAction("stub", ""), undefined, "after_start");
    expect(actionsOf(h)).toEqual(["start", ...Array(MAX_ADVANCES).fill("advance")]);
    expect(out.ok).toBe(true);
    expect(out.view?.status).toBe("limit_time");
    expect(h.events.at(-1)).toEqual({ type: "end" });
  });

  it("start does not advance a run that already stopped", async () => {
    const stopped = withStatus(awaitingGate, "stopped", { gate: null });
    const h = harness([okRes(stopped, "b1")]);
    await runSequence(h.deps, toStartAction("stub", ""), undefined, "after_start");
    expect(actionsOf(h)).toEqual(["start"]);
  });

  it("a decide is one request; it loops only if the time budget ran out", async () => {
    const decide: RunAction = { action: "decide", stepId: "s5", decision: "approve" };
    const h1 = harness([okRes(awaitingGate, "b2")]);
    await runSequence(h1.deps, decide, "b1", "paused_only");
    expect(actionsOf(h1)).toEqual(["decide"]);
    const h2 = harness([okRes(paused, "b2"), okRes(awaitingGate, "b3")]);
    await runSequence(h2.deps, decide, "b1", "paused_only");
    expect(actionsOf(h2)).toEqual(["decide", "advance"]);
  });

  it("an approve-and-hold never advances on its own (the tamper demo needs the write unsent)", async () => {
    const h = harness([okRes(withStatus(approvedHeld, "limit_time"), "b2")]);
    await runSequence(h.deps, { action: "decide", stepId: "s5", decision: "approve", hold: true }, "b1", "never");
    expect(actionsOf(h)).toEqual(["decide"]);
    const h2 = harness([okRes(withStatus(approvedHeld, "running"), "b2")]);
    await runSequence(h2.deps, { action: "tamper", stepId: "s5" }, "b1", "never");
    expect(actionsOf(h2)).toEqual(["tamper"]);
  });

  it("AC-23: an offline failure in the middle keeps the last good view and says what to retry", async () => {
    const h = harness([okRes(running, "b1"), { ok: false, error: { code: "offline" } }]);
    const out = await runSequence(h.deps, toStartAction("stub", ""), undefined, "after_start");
    expect(out.ok).toBe(false);
    expect(out.failed).toEqual({ action: { action: "advance" }, auto: "after_start" });
    expect(out.sealed).toBe("b1");
    expect(h.events.at(-1)).toEqual({ type: "fail", error: { code: "offline" } });
    expect(h.events.filter((e) => e.type === "progress")).toHaveLength(1);
    expect(h.events.some((e) => e.type === "end")).toBe(false);
  });

  it("busy messages name what is happening", () => {
    expect(busyMessageFor({ action: "start", source: "stub", request: "x" })).toBe("Running reads...");
    expect(busyMessageFor({ action: "retry" })).toMatch(/same key/);
    expect(busyMessageFor({ action: "decide", stepId: "s5", decision: "reject" })).toMatch(/rejection/);
  });
});

describe("runStart", () => {
  const missing = (): RunView =>
    withStatus(awaitingGate, "stopped", { gate: null, steps: [], approvals: [], plan: [], statusReason: "no recording named R1", source: "recorded" });

  it("AC-23: falls back to the fixed workflow, with a notice, when the build has no such recording", async () => {
    const running = withStatus(awaitingGate, "running", { gate: null, source: "template" });
    const h = harness([okRes(missing(), "bx"), okRes(running, "b1"), okRes(awaitingGate, "b2")]);
    const out = await runStart(h.deps, "R1", "ignored");
    expect(h.posts.map((p) => p.action)).toEqual([
      expect.objectContaining({ action: "start", source: "recorded", recordedId: "R1" }),
      expect.objectContaining({ action: "start", source: "template", request: "latest P2" }),
      { action: "advance" },
    ]);
    expect(h.posts[1].sealed).toBeUndefined();
    expect(h.events).toContainEqual({ type: "fallback", source: "template", notice: FALLBACK_NOTICE });
    expect(out.sealed).toBe("b2");
  });

  it("AC-18: falls back too when the server refuses the start with 'not available in this build' (400)", async () => {
    const running = withStatus(awaitingGate, "running", { gate: null, source: "template" });
    const refused: RunResult = { ok: false, error: { code: "bad_request", message: "Recording R1 is not available in this build." } };
    const h = harness([refused, okRes(running, "b1"), okRes(awaitingGate, "b2")]);
    const out = await runStart(h.deps, "R1", "");
    expect(h.posts.map((p) => (p.action.action === "start" ? p.action.source : p.action.action))).toEqual(["recorded", "template", "advance"]);
    expect(h.events).toContainEqual({ type: "fallback", source: "template", notice: FALLBACK_NOTICE });
    expect(out.ok).toBe(true);
    expect(out.sealed).toBe("b2");
  });

  it("a refused start for any other reason is an error, not a fallback", async () => {
    const h = harness([{ ok: false, error: { code: "rate_limited", retryAfterSeconds: 4 } }]);
    const out = await runStart(h.deps, "R1", "");
    expect(out.ok).toBe(false);
    expect(h.posts).toHaveLength(1);
    expect(h.events.some((e) => e.type === "fallback")).toBe(false);
  });

  it("does not fall back for any other stop", async () => {
    const stopped = withStatus(awaitingGate, "stopped", { gate: null, statusReason: "insufficient_evidence", source: "recorded" });
    const h = harness([okRes(stopped, "b1")]);
    await runStart(h.deps, "R4", "");
    expect(h.posts).toHaveLength(1);
    expect(isRecordingMissing(stopped)).toBe(false);
    expect(isRecordingMissing(missing())).toBe(true);
  });

  it("a start the server refuses as bad_request is marked refusedStart; the same error on another action, or an offline start, is not", async () => {
    const refused: RunResult = { ok: false, error: { code: "bad_request", message: "no" } };
    const h = harness([refused]);
    await runStart(h.deps, "stub", "");
    expect(h.events.filter((e) => e.type === "fail")).toEqual([{ type: "fail", error: { code: "bad_request", message: "no" }, refusedStart: true }]);

    const h2 = harness([refused]);
    await runSequence(h2.deps, { action: "advance" }, "b1", "never");
    expect(h2.events.filter((e) => e.type === "fail")).toEqual([{ type: "fail", error: { code: "bad_request", message: "no" } }]);

    const h3 = harness([{ ok: false, error: { code: "offline" } }]);
    await runStart(h3.deps, "stub", "");
    expect(h3.events.filter((e) => e.type === "fail")).toEqual([{ type: "fail", error: { code: "offline" } }]);
  });

  it("an empty request for the fixed workflow is refused here, with no request sent", async () => {
    const h = harness([okRes(awaitingGate, "b1")]);
    const out = await runStart(h.deps, "template", "   ");
    expect(out.ok).toBe(false);
    expect(h.posts).toHaveLength(0);
    expect(h.events).toEqual([{ type: "fail", error: { code: "bad_request", message: expect.stringContaining("FF-2214") }, refusedStart: true }]);
  });
});

describe("download and journal text", () => {
  it("the journal download is the verify-box JSON under a safe file name", () => {
    const d = journalDownload({ ...awaitingGate, runId: "r-../..\\evil" });
    expect(d.filename).toBe("signoff-ops-journal-r-evil.json");
    expect(d.mime).toBe("application/json");
    const parsed = JSON.parse(d.text);
    expect(parsed).toHaveLength(awaitingGate.journal.length);
    expect(parsed[0]).toMatchObject({ i: 0, type: "run_started", hash: awaitingGate.journal[0].hash, prev: awaitingGate.journal[0].prev });
  });

  it("verify text must be a JSON array", () => {
    expect(parseJournalText("[{\"i\":0}]")).toEqual({ ok: true, journal: [{ i: 0 }] });
    expect(parseJournalText("{}")).toMatchObject({ ok: false, result: { ok: false, reason: expect.stringContaining("array") } });
    expect(parseJournalText("[")).toMatchObject({ ok: false, result: { ok: false, reason: expect.stringContaining("Not valid JSON") } });
  });
});
