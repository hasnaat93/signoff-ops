"use client";

import { useEffect, useRef, useState } from "react";
import type { GateView } from "../src/domain/view.ts";
import type { DeskHandlers } from "./types.ts";
import { ArgsList } from "./ArgsList.tsx";
import { EditForm } from "./EditForm.tsx";
import { PolicyBlock } from "./PolicyBlock.tsx";
import { Stamp } from "./Stamp.tsx";
import type { StampState } from "./Stamp.tsx";
import { formatRemaining, shortRunId } from "./format.ts";
import "./desk.css";

export const RECORDED_REASON_NOTE = "The recording was made with this reason; your decision continues the recorded branch.";
export const NO_BRANCH_NOTE = "No recorded branch exists for this decision: rejecting ends the run as stopped.";

export interface SlipControls {
  approve: boolean;
  hold: boolean;
  edit: boolean;
  reject: boolean;
  reissue: boolean;
  send: boolean;
}

/**
 * Which buttons the slip offers. Policy denial always removes Approve, whatever the view flags say.
 * `expiredHere` is true when the local countdown reached zero before the server said so.
 */
export function slipControls(gate: GateView, expiredHere: boolean): SlipControls {
  const denied = gate.policy.decision === "deny";
  const state = gate.approval?.state ?? "pending";
  const effective = (state === "pending" || state === "approved") && expiredHere ? "expired" : state;
  const open = !denied && effective === "pending";
  return {
    approve: open && gate.canApprove,
    hold: open && gate.canApprove && gate.canHold,
    edit: gate.canEdit && effective !== "expired" && effective !== "void" && effective !== "used",
    reject: gate.canReject && (denied || effective === "pending"),
    reissue: !denied && (effective === "void" || effective === "expired") && (gate.canReissue || expiredHere),
    send: !denied && effective === "approved",
  };
}

/** Counts down from `remainingMs` in the browser. Starts from the prop on the server render, ticks after mount. */
function useCountdown(remainingMs: number | undefined, resetKey: string): number | undefined {
  const [left, setLeft] = useState<number | undefined>(remainingMs);
  useEffect(() => {
    if (remainingMs === undefined) {
      setLeft(undefined);
      return;
    }
    const end = performance.now() + remainingMs;
    setLeft(remainingMs);
    const id = setInterval(() => {
      const next = Math.max(0, end - performance.now());
      setLeft(next);
      if (next <= 0) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
  }, [remainingMs, resetKey]);
  return left;
}

export interface GateSlipProps {
  gate: GateView;
  runId: string;
  handlers: Pick<DeskHandlers, "onDecide" | "onReissue" | "onAdvance">;
  busy?: boolean;
  /** move focus to the slip heading when the slip appears (default true) */
  focusOnShow?: boolean;
  /** render the edit form open (tests) */
  initialEditing?: boolean;
}

export function GateSlip({ gate, runId, handlers, busy = false, focusOnShow = true, initialEditing = false }: GateSlipProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(initialEditing);
  const [reason, setReason] = useState("");
  const formRef = useRef<HTMLDivElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  /** Focus moves with the visitor: into the form when they open it, back to the Edit button when they cancel. */
  const focusMove = useRef<"into" | "back" | null>(null);
  const approval = gate.approval;
  const denied = gate.policy.decision === "deny";
  const focusKey = `${gate.stepId}:${approval?.hash ?? "none"}`;

  useEffect(() => {
    if (focusOnShow) headingRef.current?.focus();
  }, [focusKey, focusOnShow]);

  useEffect(() => {
    if (focusMove.current === "into") formRef.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
    else if (focusMove.current === "back") editButtonRef.current?.focus();
    focusMove.current = null;
  }, [editing]);

  const live = approval && (approval.state === "pending" || approval.state === "approved");
  const left = useCountdown(live ? approval.remainingMs : undefined, focusKey);
  const expiredHere = Boolean(live) && left !== undefined && left <= 0;

  const controls = slipControls(gate, expiredHere);
  const stampState: StampState | undefined = denied ? "denied" : approval ? (expiredHere ? "expired" : approval.state) : undefined;
  const idPrefix = `slip-${gate.stepId}`;
  const reasonShown = gate.rejectReasonEditable ? reason : (gate.recordedRejectReason ?? "");
  const used = approval?.state === "used";

  return (
    <section className={`slip${used ? " slip--used" : ""}${denied ? " slip--denied" : ""}`} aria-labelledby={`${idPrefix}-h`} data-gate-state={stampState ?? "none"}>
      <span className="slip__perf" aria-hidden="true" />
      <div className="slip__body">
        <header className="slip__header">
          <h2 id={`${idPrefix}-h`} ref={headingRef} tabIndex={-1} className="slip__title mono">
            APPROVAL SLIP · run {shortRunId(runId)} · step {gate.stepId}
          </h2>
          {stampState ? <Stamp state={stampState} hash={approval?.hash} previousHash={approval?.previousHash} /> : null}
        </header>

        {!editing && (controls.approve || controls.send || controls.reissue || controls.reject) ? (
          <p className="slip__jump">
            <button type="button" className="btn btn--link" onClick={() => actionsRef.current?.querySelector("button")?.focus()}>
              Go to the decision
            </button>
          </p>
        ) : null}

        <p className="slip__tool">
          <span className="label">Call</span> <code className="break">{gate.server}.{gate.tool}</code>
        </p>

        <h3 className="label slip__h">Arguments</h3>
        <ArgsList args={gate.args} />

        <h3 className="label slip__h">Policy decision</h3>
        <PolicyBlock policy={gate.policy} />

        {live ? (
          <p className="slip__expiry">
            {expiredHere ? (
              <strong>Expired. Nothing was sent.</strong>
            ) : (
              <>
                {approval.state === "approved" ? "Approved, not sent yet. " : ""}Expires in <time className="mono">{formatRemaining(left ?? 0)}</time>
                {approval.state === "approved" ? " unless it is sent." : ""}
              </>
            )}
          </p>
        ) : null}
        {approval?.state === "expired" ? <p className="slip__expiry"><strong>Expired. Nothing was sent.</strong></p> : null}
        {approval?.state === "void" ? (
          <p className="slip__expiry">
            <strong>Void.</strong> The arguments no longer hash to the approved value. Nothing was sent.
          </p>
        ) : null}
        {denied ? (
          <p className="slip__expiry">
            <strong>This write is blocked.</strong> There is nothing to approve. Nothing was sent.
          </p>
        ) : null}

        {editing ? (
          <div ref={formRef}>
          <EditForm
            key={focusKey}
            schema={gate.inputSchema}
            args={gate.args}
            idPrefix={idPrefix}
            busy={busy}
            canHold={!denied && gate.canHold && gate.canApprove}
            onCancel={() => {
              focusMove.current = "back";
              setEditing(false);
            }}
            onSubmit={(args, hold) => {
              setEditing(false);
              handlers.onDecide(gate.stepId, "edit", args, undefined, hold || undefined);
            }}
          />
          </div>
        ) : null}

        {controls.reject && gate.rejectReasonEditable ? (
          <div className="field slip__reason">
            <label htmlFor={`${idPrefix}-reason`} className="field__label">
              Reject reason
            </label>
            <input
              id={`${idPrefix}-reason`}
              type="text"
              maxLength={300}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              aria-describedby={`${idPrefix}-reason-note`}
            />
            <p id={`${idPrefix}-reason-note`} className="field__hint muted">
              Optional. It is journaled and ends the run as stopped.
            </p>
          </div>
        ) : null}
        {/* Under a recording the reason is not the visitor's to type: it is read out as text, not offered as a field. */}
        {controls.reject && !gate.rejectReasonEditable ? (
          <div className="slip__reason">
            {gate.recordedRejectReason ? (
              <p>
                <span className="label">Recorded reject reason</span> {gate.recordedRejectReason}
              </p>
            ) : null}
            <p className="field__hint muted">{gate.hasRecordedRejectBranch ? RECORDED_REASON_NOTE : NO_BRANCH_NOTE}</p>
          </div>
        ) : null}

        {!editing ? (
          <div className="slip__actions" ref={actionsRef}>
            {controls.approve ? (
              <button type="button" className="btn btn--primary btn--main" disabled={busy} onClick={() => handlers.onDecide(gate.stepId, "approve")}>
                Approve
              </button>
            ) : null}
            {controls.hold ? (
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => handlers.onDecide(gate.stepId, "approve", undefined, undefined, true)}>
                Approve and hold
              </button>
            ) : null}
            {controls.send ? (
              <button type="button" className="btn btn--primary btn--main" disabled={busy} onClick={() => handlers.onAdvance()}>
                Send now
              </button>
            ) : null}
            {controls.edit ? (
              <button
                type="button"
                className="btn btn--main"
                ref={editButtonRef}
                disabled={busy}
                onClick={() => {
                  focusMove.current = "into";
                  setEditing(true);
                }}
              >
                Edit
              </button>
            ) : null}
            {controls.reject ? (
              <button
                type="button"
                className="btn btn--reject btn--main"
                disabled={busy}
                onClick={() => handlers.onDecide(gate.stepId, "reject", undefined, reasonShown || undefined)}
              >
                Reject
              </button>
            ) : null}
            {controls.reissue ? (
              <button type="button" className="btn btn--primary btn--main" disabled={busy} onClick={() => handlers.onReissue(gate.stepId)}>
                Request approval again
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
