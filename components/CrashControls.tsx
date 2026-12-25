"use client";

import { useEffect, useRef, useState } from "react";
import type { RunView } from "../src/domain/view.ts";
import type { CrashPointChoice, DeskHandlers } from "./types.ts";
import "./desk.css";

export const CRASH_EXPLANATION =
  "The crash is injected by this demo. The service is a simulation that honours idempotency keys. A service that ignores keys needs a business-key lookup (see Limits).";

export const FLAKY_TOOL = "notify.send_message";

/** The step a "Tamper after approval" press targets: the approved, unsent step. */
export function tamperTarget(view: RunView): string | undefined {
  return view.approvals.find((a) => a.state === "approved")?.stepId ?? (view.gate?.approval?.state === "approved" ? view.gate.stepId : undefined);
}

export interface CrashControlsProps {
  view: RunView | null;
  handlers: Pick<DeskHandlers, "onArmCrash" | "onRetry" | "onTamper" | "onSetFlaky" | "onReset">;
  busy?: boolean;
}

export function CrashControls({ view, handlers, busy = false }: CrashControlsProps) {
  const [point, setPoint] = useState<CrashPointChoice>("after_send");
  const [failFirst, setFailFirst] = useState(2);
  const armed = view?.crash.armed ?? view?.crash.pending;
  const flakyOn = (view?.flaky?.failFirst ?? 0) > 0;
  const tamperId = view ? tamperTarget(view) : undefined;
  const canRetry = Boolean(view && (view.can.retry || view.crash.canRetry));

  // A control is disabled while a request runs and the browser drops focus from a disabled element. Give focus back
  // to the control the visitor was using once the request ends, unless they moved on to something else meanwhile.
  const lastFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (busy) return;
    const el = lastFocused.current;
    if (el && el.isConnected && (document.activeElement === document.body || document.activeElement === null)) el.focus();
  }, [busy]);

  return (
    <div
      className="controls"
      onFocus={(e) => {
        lastFocused.current = e.target as HTMLElement;
      }}
      onBlur={(e) => {
        if (e.relatedTarget) lastFocused.current = null;
      }}
    >
      <fieldset className="controls__group">
        <legend className="label">Crash and retry</legend>
        <div className="controls__radios">
          <label className="radio">
            <input type="radio" name="crash-point" checked={point === "before_send"} onChange={() => setPoint("before_send")} /> Before send
          </label>
          <label className="radio">
            <input type="radio" name="crash-point" checked={point === "after_send"} onChange={() => setPoint("after_send")} /> After send
          </label>
        </div>
        <div className="controls__buttons">
          <button type="button" className="btn" disabled={busy || !view?.crash.canArm} onClick={() => handlers.onArmCrash(point)}>
            Simulate crash (injected)
          </button>
          <button type="button" className="btn" disabled={busy || !canRetry} onClick={() => handlers.onRetry()}>
            Retry
          </button>
        </div>
        {armed ? (
          <p className="controls__armed" role="status">
            Armed: the next write will crash {armed === "before_send" ? "before" : "after"} it is sent.
          </p>
        ) : null}
        <p className="muted controls__note">{CRASH_EXPLANATION}</p>
      </fieldset>

      <fieldset className="controls__group">
        <legend className="label">Flaky service</legend>
        <label className="radio">
          <input
            type="checkbox"
            checked={flakyOn}
            disabled={busy || !view}
            onChange={(e) => handlers.onSetFlaky(FLAKY_TOOL, e.target.checked ? failFirst : 0)}
          />{" "}
          Flaky notify service
        </label>
        <label className="controls__select">
          <span>Fails the first</span>
          <select
            value={flakyOn ? (view?.flaky?.failFirst ?? failFirst) : failFirst}
            disabled={busy || !view}
            onChange={(e) => {
              const n = Number(e.target.value);
              setFailFirst(n);
              if (flakyOn) handlers.onSetFlaky(FLAKY_TOOL, n);
            }}
          >
            {[1, 2, 3, 4].map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? "call" : "calls"}
              </option>
            ))}
          </select>
        </label>
        <p className="muted controls__note">
          {view ? "" : "Start a run first: this setting belongs to a run and is off until there is one. "}Each call is tried up to 3 times with the same key. Three or more failures use them up and the step fails.
        </p>
      </fieldset>

      <div className="controls__group controls__group--plain">
        <div className="controls__buttons">
          <button type="button" className="btn" disabled={busy || !view?.can.tamper || !tamperId} onClick={() => tamperId && handlers.onTamper(tamperId)}>
            Tamper after approval
          </button>
          <button type="button" className="btn" disabled={busy || !view?.can.reset} onClick={() => handlers.onReset()}>
            Reset
          </button>
        </div>
        <p className="muted controls__note">Tamper rewrites one argument between approval and send. Use Approve and hold first, then Tamper, then Send now.</p>
      </div>
    </div>
  );
}
