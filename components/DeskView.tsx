import type { ReactNode } from "react";
import type { RunView } from "../src/domain/view.ts";
import type { DeskError, DeskHandlers, SourceOptionId, VerifyResult } from "./types.ts";
import { Banners } from "./Banners.tsx";
import { CrashControls } from "./CrashControls.tsx";
import { EffectsPanel } from "./EffectsPanel.tsx";
import { ErrorNotice } from "./ErrorNotice.tsx";
import { FinalPanel } from "./FinalPanel.tsx";
import { GateSlip } from "./GateSlip.tsx";
import { JournalPanel } from "./JournalPanel.tsx";
import { LimitsBlock } from "./LimitsBlock.tsx";
import { PlanList } from "./PlanList.tsx";
import { RunBar } from "./RunBar.tsx";
import { SourceAvailability } from "./SourcePicker.tsx";
import { Shape } from "./Shape.tsx";
import { StepDetail } from "./StepDetail.tsx";
import { VerifyBox } from "./VerifyBox.tsx";
import { journalJson } from "./journal-json.ts";
import { statusLabel } from "./format.ts";
import { sourceOption } from "./sources.ts";
import "./desk.css";

export interface DeskViewProps {
  view: RunView | null;
  handlers: DeskHandlers;
  source: SourceOptionId;
  request: string;
  onSourceChange(id: SourceOptionId): void;
  onRequestChange(text: string): void;
  verifyResult?: VerifyResult | null;
  /** a request is in flight and there is no view to show yet */
  loading?: boolean;
  loadingMessage?: string;
  error?: DeskError | null;
  onRetryRequest?: () => void;
  /** disables buttons while a request is in flight */
  busy?: boolean;
  /** what the status line says while a request is in flight and a run is already shown */
  busyMessage?: string;
  /** a one-line notice under the run bar (for example the fallback to the fixed workflow) */
  notice?: string | null;
  /** the source options this build offers (default all) */
  available?: readonly SourceOptionId[];
  /** move focus to the slip heading when a gate appears (default true) */
  focusGate?: boolean;
  /** open the edit form on first render (tests) */
  initialEditing?: boolean;
}

function statusLine(view: RunView): string {
  if (view.status === "crashed" && /^injected/i.test(view.statusReason ?? "")) return `Run ${view.runId}: Crashed (injected). ${(view.statusReason ?? "").replace(/\.+$/, "")}.`;
  // a write that failed after its retries pauses the run; it is not the injected crash and the line does not call it one
  if (view.status === "crashed") return `Run ${view.runId}: Write failed, run paused (${(view.statusReason ?? "").replace(/\.+$/, "")}).`;
  // a stopped run says why in the banner and in the result; the status line stays short
  if (view.status === "stopped") return `Run ${view.runId}: ${statusLabel(view.status)}.`;
  return `Run ${view.runId}: ${statusLabel(view.status)}${view.statusReason ? ` (${view.statusReason})` : ""}.`;
}

function Section({ id, title, className, children }: { id: string; title: string; className: string; children: ReactNode }) {
  return (
    <section className={`desk__sec ${className}`} aria-labelledby={id}>
      <h2 id={id} className="desk__h">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * Pure layout of the Desk: no fetching, no storage. Wide (>= 1100 px) three columns, 720 to 1099 two, below 720 one
 * in the order Gate, Plan, Effects, Journal (CSS `order` on the sections; see desk.css).
 */
export function DeskView(props: DeskViewProps) {
  const { view, handlers, source, request, verifyResult, loading = false, error, busy = false, focusGate = true } = props;
  const runBusy = busy || loading;
  const canContinue = view !== null && (view.status === "limit_time" || (view.can.advance && view.status === "running"));
  const option = sourceOption(source);
  const bad = verifyResult && !verifyResult.ok ? verifyResult.firstBadIndex : undefined;

  return (
    <SourceAvailability.Provider value={props.available ?? null}>
    <div className="desk" data-view-state={loading ? "loading" : view ? view.status : "empty"}>
      <RunBar
        source={source}
        request={request}
        onSourceChange={props.onSourceChange}
        onRequestChange={props.onRequestChange}
        onRun={() => handlers.onStart(option.choice, request)}
        onContinue={canContinue ? () => handlers.onAdvance() : undefined}
        hasRun={Boolean(view)}
        busy={runBusy}
      />

      {props.notice ? (
        <p className="desk__notice" data-notice="fallback">
          {props.notice}
        </p>
      ) : null}

      <p className="desk__status" role="status" aria-live="polite">
        {loading ? (
          <>
            <Shape kind="half" /> {props.loadingMessage ?? "Running reads..."}
          </>
        ) : view && busy && props.busyMessage ? (
          <>
            <Shape kind="half" /> {props.busyMessage}
          </>
        ) : view ? (
          <>
            <span className="muted">{view.sourceLabel}</span> {statusLine(view)}
          </>
        ) : null}
      </p>

      {error ? <ErrorNotice error={error} onNewRun={handlers.onReset} onRetry={props.onRetryRequest} busy={runBusy} /> : null}
      {view ? <Banners banners={view.banners} diverged={view.diverged} /> : null}

      <div className="desk__grid" aria-busy={loading}>
        <div className="desk__col desk__col--centre">
          {view?.gate ? (
            <Section id="desk-gate-h" title="Gate" className="desk__sec--gate">
              <GateSlip
                key={`${view.gate.stepId}:${view.gate.approval?.hash ?? "none"}`}
                gate={view.gate}
                runId={view.runId}
                handlers={handlers}
                busy={runBusy}
                focusOnShow={focusGate}
                initialEditing={props.initialEditing}
              />
            </Section>
          ) : null}

          {!view && !loading ? (
            <Section id="desk-empty-h" title="Run" className="desk__sec--gate">
              <p className="desk__empty">No run yet. Press Run.</p>
            </Section>
          ) : null}

          {view?.final ? (
            <Section id="desk-final-h" title="Result" className="desk__sec--final">
              <FinalPanel key={view.runId} final={view.final} focusOnShow={focusGate} />
            </Section>
          ) : null}

          {view && view.steps.length > 0 ? (
            <Section id="desk-steps-h" title="Calls" className="desk__sec--steps">
              <p className="muted steps__hint">Click a call to see its arguments, the policy decision and the result.</p>
              <ol className="steps">
                {view.steps.map((s, n) => (
                  <li key={s.id} className="steps__item">
                    <details open={n === view.steps.length - 1 && s.id !== view.gate?.stepId}>
                      <summary>
                        <span className="mono">{s.id}</span> <span className="mono">{s.server}.{s.tool}</span> <span className="muted">{s.status}</span>
                      </summary>
                      <StepDetail step={s} />
                    </details>
                  </li>
                ))}
              </ol>
            </Section>
          ) : null}

          <Section id="desk-controls-h" title="Crash, retry, tamper" className="desk__sec--controls">
            <CrashControls view={view} handlers={handlers} busy={runBusy} />
          </Section>
        </div>

        <div className="desk__col desk__col--left">
          <Section id="desk-plan-h" title="Plan" className="desk__sec--plan">
            <PlanList plan={view?.plan ?? []} loading={loading && !view} />
          </Section>
        </div>

        <div className="desk__col desk__col--right">
          <Section id="desk-effects-h" title="Effects" className="desk__sec--effects">
            <EffectsPanel effects={view?.effects ?? []} effectCounts={view?.effectCounts ?? {}} />
          </Section>
          <Section id="desk-journal-h" title="Journal" className="desk__sec--journal">
            <JournalPanel key={view?.runId ?? "none"} rows={view?.journal ?? []} firstBadIndex={bad} onDownload={view ? handlers.onDownloadJournal : undefined} />
          </Section>
          <Section id="desk-verify-h" title="Verify journal" className="desk__sec--verify">
            <VerifyBox key={view?.runId ?? "none"} journalText={view ? journalJson(view.journal) : ""} result={verifyResult} onVerify={handlers.onVerify} busy={runBusy} />
          </Section>
        </div>
      </div>

      <LimitsBlock view={view} />
    </div>
    </SourceAvailability.Provider>
  );
}
