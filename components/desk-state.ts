/**
 * Client state of the Desk: a reducer, the saved-state helpers (sessionStorage, always guarded) and the request
 * sequences (Run = start then advance, repeated while the time budget of one request runs out).
 * No DOM and no React: the container (Desk.tsx) wires these to `useReducer`, `fetch` and `window`.
 */
import type { RunAction } from "../src/domain/api.ts";
import type { RunView } from "../src/domain/view.ts";
import { looksLikeView } from "./api-client.ts";
import type { RunResult } from "./api-client.ts";
import { journalJson } from "./journal-json.ts";
import { DEFAULT_SOURCE, SOURCE_OPTIONS, sourceOption } from "./sources.ts";
import type { DeskError, SourceOptionId, VerifyResult } from "./types.ts";

/** Total `advance` calls one press of Run (or Continue) may make while the status stays `limit_time`. */
export const MAX_ADVANCES = 5;
export const STORAGE_KEY = "signoff-ops:desk:v1";
export const FALLBACK_NOTICE = "This build has no recording for the selected run. Showing the fixed workflow (no model) instead.";
export const EMPTY_REQUEST_MESSAGE = "Type an issue id such as FF-2214, or latest P2.";

/** The recorded run ids the page may offer. R1b is the reject branch of R1 and is never offered. */
export type RecordingId = "R1" | "R2" | "R3" | "R4";
export interface RecordingInfo {
  id: RecordingId;
}

export function availableSources(recordings: readonly RecordingInfo[]): SourceOptionId[] {
  const ids = new Set<string>(recordings.map((r) => r.id));
  return SOURCE_OPTIONS.filter((o) => o.id === "template" || o.id === "stub" || ids.has(o.id)).map((o) => o.id);
}

/** R1 when it is available, else the fixed workflow. */
export function defaultSource(recordings: readonly RecordingInfo[]): SourceOptionId {
  return availableSources(recordings).includes(DEFAULT_SOURCE) ? DEFAULT_SOURCE : "template";
}

export interface DeskState {
  view: RunView | null;
  /** the sealed state blob the server gave with `view`; sent back with the next action */
  sealed: string | null;
  /** wall-clock ms when `view` arrived (the countdown is relative to it) */
  viewAt: number | null;
  source: SourceOptionId;
  request: string;
  busy: boolean;
  busyMessage: string;
  verify: VerifyResult | null;
  firstBadIndex: number | undefined;
  error: DeskError | null;
  notice: string | null;
  /** true once the visitor has done something in this page load (focus may then move to a new gate) */
  touched: boolean;
  restored: boolean;
}

export function initialState(recordings: readonly RecordingInfo[]): DeskState {
  const source = defaultSource(recordings);
  return {
    view: null,
    sealed: null,
    viewAt: null,
    source,
    request: sourceOption(source).request,
    busy: false,
    busyMessage: "",
    verify: null,
    firstBadIndex: undefined,
    error: null,
    notice: null,
    touched: false,
    restored: false,
  };
}

export interface SavedDesk {
  v: 1;
  source: SourceOptionId;
  request: string;
  sealed: string | null;
  view: RunView | null;
  /** when `view` arrived */
  savedAt: number;
}

export type DeskAction =
  | { type: "hydrate"; saved: SavedDesk; now: number }
  | { type: "select_source"; id: SourceOptionId }
  | { type: "set_request"; text: string }
  | { type: "begin"; message: string }
  | { type: "progress"; sealed: string; view: RunView; at: number }
  /** `refusedStart`: a request to start a new run was refused, so the run on screen is not the one asked for */
  | { type: "fail"; error: DeskError; refusedStart?: boolean }
  | { type: "end" }
  | { type: "reset" }
  | { type: "verify_result"; result: VerifyResult }
  | { type: "fallback"; source: SourceOptionId; notice: string }
  | { type: "clear_error" };

/** Subtracts the time spent away from every countdown, so a restored slip shows what is left. Display only. */
export function shiftRemaining(view: RunView, elapsedMs: number): RunView {
  const e = Math.max(0, elapsedMs);
  if (e === 0) return view;
  const shift = <T extends { remainingMs?: number }>(a: T): T => (a.remainingMs === undefined ? a : { ...a, remainingMs: Math.max(0, a.remainingMs - e) });
  return {
    ...view,
    approvals: view.approvals.map(shift),
    gate: view.gate ? { ...view.gate, approval: view.gate.approval ? shift(view.gate.approval) : view.gate.approval } : view.gate,
  };
}

export function deskReducer(state: DeskState, action: DeskAction): DeskState {
  switch (action.type) {
    case "hydrate": {
      const { saved, now } = action;
      return {
        ...state,
        source: saved.source,
        request: saved.request,
        sealed: saved.sealed,
        view: saved.view ? shiftRemaining(saved.view, now - saved.savedAt) : null,
        viewAt: saved.view ? saved.savedAt : null,
        restored: saved.view !== null,
      };
    }
    case "select_source":
      if (action.id === state.source) return state;
      return { ...state, source: action.id, request: sourceOption(action.id).request, error: null, notice: null, touched: true };
    case "set_request":
      return { ...state, request: action.text };
    case "begin":
      return { ...state, busy: true, busyMessage: action.message, error: null, touched: true };
    case "progress": {
      const newRun = state.view?.runId !== action.view.runId;
      return {
        ...state,
        view: action.view,
        sealed: action.sealed,
        viewAt: action.at,
        restored: false,
        ...(newRun ? { verify: null, firstBadIndex: undefined } : {}),
      };
    }
    case "fail":
      // The last view and sealed blob stay: an offline or rate-limited answer must not lose the run. A refused start is the
      // exception: the request was never run, and an old run left under the refusal reads as its result.
      return {
        ...state,
        busy: false,
        busyMessage: "",
        error: action.error,
        ...(action.refusedStart ? { view: null, sealed: null, viewAt: null, verify: null, firstBadIndex: undefined, restored: false } : {}),
      };
    case "end":
      return { ...state, busy: false, busyMessage: "" };
    case "reset":
      return { ...state, view: null, sealed: null, viewAt: null, busy: false, busyMessage: "", verify: null, firstBadIndex: undefined, error: null, notice: null, restored: false, touched: true };
    case "verify_result":
      return {
        ...state,
        busy: false,
        busyMessage: "",
        verify: action.result,
        firstBadIndex: action.result.ok ? undefined : action.result.firstBadIndex,
      };
    case "fallback":
      return { ...state, source: action.source, request: sourceOption(action.source).request, notice: action.notice };
    case "clear_error":
      return { ...state, error: null };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// sessionStorage (every access guarded: private mode, disabled storage and a full quota must not break the page)

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** `window.sessionStorage`, or null when the browser refuses it (the property access itself can throw). */
export function safeSessionStorage(): StorageLike | null {
  try {
    if (typeof window === "undefined") return null;
    const s = window.sessionStorage;
    return s ?? null;
  } catch {
    return null;
  }
}

const SOURCE_IDS: readonly string[] = SOURCE_OPTIONS.map((o) => o.id);

export function parseSaved(text: string | null): SavedDesk | null {
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1 || typeof r.source !== "string" || !SOURCE_IDS.includes(r.source) || typeof r.request !== "string") return null;
  if (typeof r.savedAt !== "number" || !Number.isFinite(r.savedAt)) return null;
  const sealed = r.sealed === null ? null : typeof r.sealed === "string" ? r.sealed : undefined;
  if (sealed === undefined) return null;
  const view = r.view === null ? null : looksLikeView(r.view) ? r.view : undefined;
  if (view === undefined) return null;
  // A view without its sealed blob (or the reverse) cannot be continued: drop the run, keep the choice of source.
  if ((view === null) !== (sealed === null)) return { v: 1, source: r.source as SourceOptionId, request: r.request, sealed: null, view: null, savedAt: r.savedAt };
  return { v: 1, source: r.source as SourceOptionId, request: r.request.slice(0, 500), sealed, view, savedAt: r.savedAt };
}

export function loadSaved(storage: StorageLike | null): SavedDesk | null {
  if (!storage) return null;
  try {
    return parseSaved(storage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Writes the part of the state worth keeping. Returns false when the browser refused (quota, private mode). */
export function saveState(storage: StorageLike | null, state: Pick<DeskState, "source" | "request" | "sealed" | "view" | "viewAt">, now: number): boolean {
  if (!storage) return false;
  const withRun = state.sealed !== null && state.view !== null;
  const saved: SavedDesk = {
    v: 1,
    source: state.source,
    request: state.request,
    sealed: withRun ? state.sealed : null,
    view: withRun ? state.view : null,
    savedAt: state.viewAt ?? now,
  };
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(saved));
    return true;
  } catch {
    // Most likely a full quota (a long journal). Keep the source and drop the run so the choice at least survives.
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify({ ...saved, sealed: null, view: null }));
    } catch {
      /* nothing more to do */
    }
    return false;
  }
}

export function clearSaved(storage: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// actions and sequences

/** The `start` action for a picker choice. Recorded and stub runs use the request fixed by the source. */
export function toStartAction(source: SourceOptionId, request: string): RunAction {
  const option = sourceOption(source);
  const text = (option.requestEditable ? request.trim() : option.request).slice(0, 500);
  return {
    action: "start",
    source: option.choice.source,
    request: text,
    ...(option.choice.recordedId ? { recordedId: option.choice.recordedId } : {}),
  };
}

/** The text a fixed-workflow request must have before it is sent (the server also checks). */
export function startRequestProblem(source: SourceOptionId, request: string): string | null {
  const option = sourceOption(source);
  return option.requestEditable && request.trim() === "" ? EMPTY_REQUEST_MESSAGE : null;
}

export function busyMessageFor(action: RunAction): string {
  switch (action.action) {
    case "start":
    case "advance":
      return "Running reads...";
    case "decide":
      return action.decision === "reject" ? "Recording your rejection..." : action.hold ? "Recording your approval..." : "Sending after approval...";
    case "reissue":
      return "Requesting approval again...";
    case "arm_crash":
      return "Arming the injected crash...";
    case "retry":
      return "Retrying with the same key...";
    case "tamper":
      return "Rewriting an argument...";
    case "set_flaky":
      return "Updating the flaky service...";
    case "reset":
      return "Resetting...";
  }
}

/** `start` of a recording the build lacks is refused with a 400 saying so (src/api/run.ts). */
export function isRecordingMissingError(error: DeskError): boolean {
  return error.code === "bad_request" && /not available in this build/i.test(error.message ?? "");
}

/** The replay driver itself answers `stopped` with this reason when the build has no such recording. */
export function isRecordingMissing(view: RunView): boolean {
  return view.source === "recorded" && view.status === "stopped" && /no recording named/i.test(view.statusReason ?? "");
}

export interface SequenceDeps {
  post(action: RunAction, sealed: string | undefined): Promise<RunResult>;
  dispatch(action: DeskAction): void;
  now(): number;
}

export type AutoAdvance = "after_start" | "paused_only" | "never";

export interface SequenceOutcome {
  ok: boolean;
  view?: RunView;
  sealed?: string;
  /** set when a request failed: pressing "Try again" sends this action (with the same follow-up) */
  failed?: { action: RunAction; auto: AutoAdvance };
  /** the error that ended the sequence */
  error?: DeskError;
}

/**
 * Sends `first`, then keeps sending `advance` so the visitor never sees a stall:
 *  - after `start`, one advance when the run is `running` (Run = start then advance);
 *  - after any action, repeated advances while the status is `limit_time`, at most MAX_ADVANCES in total.
 * Every response replaces the view (`progress`). A failed request ends the sequence and keeps the last view.
 * Dispatches `begin` before each request and ends with `end` or `fail`.
 */
export async function runSequence(deps: SequenceDeps, first: RunAction, sealed: string | undefined, auto: AutoAdvance): Promise<SequenceOutcome> {
  let action: RunAction = first;
  let currentSealed = sealed;
  let advances = 0;
  let last: { view: RunView; sealed: string } | undefined;
  for (;;) {
    deps.dispatch({ type: "begin", message: busyMessageFor(action) });
    const res = await deps.post(action, currentSealed);
    if (!res.ok) {
      deps.dispatch({ type: "fail", error: res.error, ...(action.action === "start" && res.error.code === "bad_request" ? { refusedStart: true } : {}) });
      return { ok: false, ...(last ?? {}), failed: { action, auto }, error: res.error };
    }
    const { view, sealed: next } = res.response;
    last = { view, sealed: next };
    currentSealed = next;
    deps.dispatch({ type: "progress", sealed: next, view, at: deps.now() });
    if (action.action === "advance") advances++;
    const status = view.status;
    const continues =
      auto === "never"
        ? false
        : action.action === "start"
          ? auto === "after_start" && (status === "running" || status === "limit_time")
          : status === "limit_time";
    if (!continues || advances >= MAX_ADVANCES) break;
    action = { action: "advance" };
  }
  deps.dispatch({ type: "end" });
  return { ok: true, ...(last ?? {}) };
}

/**
 * Run: start the chosen source, advance, and fall back to the fixed workflow when the build has no such recording.
 */
export async function runStart(
  deps: SequenceDeps,
  source: SourceOptionId,
  request: string,
): Promise<SequenceOutcome> {
  const problem = startRequestProblem(source, request);
  if (problem) {
    deps.dispatch({ type: "fail", error: { code: "bad_request", message: problem }, refusedStart: true });
    return { ok: false };
  }
  const out = await runSequence(deps, toStartAction(source, request), undefined, "after_start");
  const recorded = sourceOption(source).choice.source === "recorded";
  const missing = recorded && (out.ok ? Boolean(out.view && isRecordingMissing(out.view)) : Boolean(out.error && isRecordingMissingError(out.error)));
  if (missing) {
    const fallback: SourceOptionId = "template";
    deps.dispatch({ type: "fallback", source: fallback, notice: FALLBACK_NOTICE });
    return runSequence(deps, toStartAction(fallback, sourceOption(fallback).request), undefined, "after_start");
  }
  return out;
}

export function journalDownload(view: RunView): { filename: string; text: string; mime: string } {
  const id = view.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "run";
  return { filename: `signoff-ops-journal-${id}.json`, text: journalJson(view.journal), mime: "application/json" };
}

/** Parses the verify box text. The server wants an array: anything else is answered here. */
export function parseJournalText(text: string): { ok: true; journal: unknown[] } | { ok: false; result: VerifyResult } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, result: { ok: false, reason: `Not valid JSON: ${e instanceof Error ? e.message : "parse error"}` } };
  }
  if (!Array.isArray(parsed)) return { ok: false, result: { ok: false, reason: "The journal must be a JSON array of entries." } };
  return { ok: true, journal: parsed };
}
