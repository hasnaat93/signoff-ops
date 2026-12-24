"use client";

/**
 * The live Desk container: wires the presentational DeskView to POST /api/run and /api/verify.
 * All logic that can run without a DOM is in desk-state.ts (reducer, saved state, request sequences) and
 * api-client.ts (fetch and error mapping). This file holds only the React and browser glue.
 *
 * First render is the empty state for the default source, so the static export shows the first screen
 * (source picker, request box, Run) without a round trip. A saved run is restored after mount.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { RunAction } from "../src/domain/api.ts";
import { DeskView } from "./DeskView.tsx";
import { postRun, postVerify } from "./api-client.ts";
import {
  availableSources,
  clearSaved,
  deskReducer,
  initialState,
  journalDownload,
  loadSaved,
  parseJournalText,
  runSequence,
  runStart,
  safeSessionStorage,
  saveState,
} from "./desk-state.ts";
import type { AutoAdvance, DeskAction, RecordingInfo, SequenceDeps, SequenceOutcome } from "./desk-state.ts";
import type { DeskHandlers, SourceChoice, SourceOptionId } from "./types.ts";

export interface DeskProps {
  /** the recorded runs this build has (passed by the page); empty means only the two live sources */
  recordings?: readonly RecordingInfo[];
}

/** The `signoff:open-recording` event the Recordings tab dispatches. */
export const OPEN_RECORDING_EVENT = "signoff:open-recording";

function sourceIdOf(choice: SourceChoice): SourceOptionId {
  return choice.source === "recorded" ? (choice.recordedId ?? "R1") : choice.source;
}

function triggerDownload(file: { filename: string; text: string; mime: string }): void {
  const url = URL.createObjectURL(new Blob([file.text], { type: file.mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = file.filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke after the click has been handled.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Desk({ recordings = [] }: DeskProps) {
  const recordingsKey = recordings.map((r) => r.id).join("|");
  const stableRecordings = useMemo(() => recordings, [recordingsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const available = useMemo(() => availableSources(stableRecordings), [stableRecordings]);
  const [state, rawDispatch] = useReducer(deskReducer, stableRecordings, initialState);
  const [ready, setReady] = useState(false);

  const sealedRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const failedRef = useRef<SequenceOutcome["failed"]>(undefined);
  // The download handler reads the latest view without being rebuilt on every response.
  const stateRef = useRef(state);
  stateRef.current = state;

  const dispatch = useCallback((a: DeskAction) => {
    if (a.type === "progress") sealedRef.current = a.sealed;
    if (a.type === "reset") sealedRef.current = null;
    rawDispatch(a);
  }, []);

  const deps = useMemo<SequenceDeps>(() => ({ post: (a, s) => postRun(a, s), dispatch, now: () => Date.now() }), [dispatch]);

  // Restore a saved run after mount (never during render: the server render has no storage).
  useEffect(() => {
    const storage = safeSessionStorage();
    const saved = loadSaved(storage);
    if (saved && available.includes(saved.source)) {
      sealedRef.current = saved.sealed;
      rawDispatch({ type: "hydrate", saved, now: Date.now() });
    } else if (saved) {
      clearSaved(storage);
    }
    setReady(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the sealed blob, the view and the chosen source in sessionStorage.
  useEffect(() => {
    if (!ready) return;
    saveState(safeSessionStorage(), state, Date.now());
  }, [ready, state.source, state.request, state.sealed, state.view, state.viewAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // The Recordings tab asks the Desk to select a recorded run and show itself.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const raw = (e as CustomEvent<{ recordedId?: unknown } | undefined>).detail?.recordedId;
      const id = raw === "R1b" ? "R1" : raw;
      if ((id === "R1" || id === "R2" || id === "R3" || id === "R4") && available.includes(id) && !busyRef.current) {
        dispatch({ type: "select_source", id });
      }
      try {
        if (window.location.hash !== "#desk") window.location.hash = "desk";
      } catch {
        /* ignore */
      }
    };
    window.addEventListener(OPEN_RECORDING_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_RECORDING_EVENT, onOpen);
  }, [available, dispatch]);

  /** One request sequence at a time: the buttons are disabled while busy, this covers a double click before the render. */
  const guarded = useCallback(async (fn: () => Promise<SequenceOutcome | void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const out = await fn();
      failedRef.current = out ? out.failed : undefined;
    } finally {
      busyRef.current = false;
    }
  }, []);

  const act = useCallback(
    (action: RunAction, auto: AutoAdvance) =>
      guarded(async () => {
        const sealed = sealedRef.current;
        if (sealed === null) {
          dispatch({ type: "fail", error: { code: "bad_request", message: "There is no run to act on. Press Run." } });
          return;
        }
        return runSequence(deps, action, sealed, auto);
      }),
    [guarded, deps, dispatch],
  );

  const handlers = useMemo<DeskHandlers>(
    () => ({
      onStart: (choice, request) => void guarded(() => runStart(deps, sourceIdOf(choice), request)),
      onAdvance: () => void act({ action: "advance" }, "paused_only"),
      onDecide: (stepId, decision, args, reason, hold) =>
        void act(
          {
            action: "decide",
            stepId,
            decision,
            ...(args ? { args } : {}),
            ...(reason ? { reason } : {}),
            ...(hold ? { hold: true } : {}),
          },
          hold ? "never" : "paused_only",
        ),
      onReissue: (stepId) => void act({ action: "reissue", stepId }, "paused_only"),
      onArmCrash: (point) => void act({ action: "arm_crash", point }, "never"),
      onRetry: () => void act({ action: "retry" }, "paused_only"),
      onTamper: (stepId) => void act({ action: "tamper", stepId }, "never"),
      onSetFlaky: (tool, failFirst) => void act({ action: "set_flaky", tool, failFirst }, "never"),
      onReset: () => {
        // The server holds nothing between requests, so there is nothing to reset there: forget the saved run.
        failedRef.current = undefined;
        clearSaved(safeSessionStorage());
        dispatch({ type: "reset" });
      },
      onDownloadJournal: () => {
        const view = stateRef.current.view;
        if (view) triggerDownload(journalDownload(view));
      },
      onVerify: (text) =>
        void guarded(async () => {
          const parsed = parseJournalText(text);
          if (!parsed.ok) {
            dispatch({ type: "verify_result", result: parsed.result });
            return;
          }
          dispatch({ type: "begin", message: "Verifying the journal..." });
          const res = await postVerify(parsed.journal);
          if (res.ok) {
            dispatch({ type: "verify_result", result: res.result });
          } else if (res.error.code === "bad_request") {
            dispatch({ type: "verify_result", result: { ok: false, reason: res.error.message ?? "The server refused this journal." } });
          } else {
            dispatch({ type: "fail", error: res.error });
          }
        }),
    }),
    [act, deps, dispatch, guarded],
  );

  const retryRequest = useCallback(() => {
    const failed = failedRef.current;
    if (!failed) {
      dispatch({ type: "clear_error" });
      return;
    }
    void guarded(() => runSequence(deps, failed.action, failed.action.action === "start" ? undefined : (sealedRef.current ?? undefined), failed.auto));
  }, [deps, dispatch, guarded]);

  return (
    <DeskView
      view={state.view}
      handlers={handlers}
      source={state.source}
      request={state.request}
      onSourceChange={(id) => dispatch({ type: "select_source", id })}
      onRequestChange={(text) => dispatch({ type: "set_request", text })}
      verifyResult={state.verify}
      loading={state.busy && state.view === null}
      loadingMessage={state.busyMessage}
      busy={state.busy}
      busyMessage={state.busyMessage}
      error={state.error}
      onRetryRequest={retryRequest}
      notice={state.notice}
      available={available}
      focusGate={state.touched && !state.restored}
    />
  );
}
