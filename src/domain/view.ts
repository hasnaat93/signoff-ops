/**
 * What the Desk renders: derived from RunState by `buildView` (src/engine/view.ts), never stored.
 * Single owner: the lead. Plain data only, so the UI can build fixtures from this type.
 * All text in here may include untrusted data: the UI renders it as plain React text.
 */
import type { PlanStep, PolicyWarning, RunStatus, Severity, Variant, DriverId, ApprovalState, JournalType, RecordedId, Source } from "./types.ts";

export interface StepView {
  id: string;
  name: string;
  kind: "read" | "write" | "host";
  server: string;
  tool: string;
  args: unknown;
  status: string;
  policy?: { decision: "allow" | "approval" | "deny"; rule?: string; reasons: string[]; warnings: PolicyWarning[] };
  attempts: number;
  /** untrusted tool output, truncated and redacted, shown as plain text in a labelled box */
  resultText?: string;
  resultTrust?: "untrusted" | "trusted";
  resultHash?: string;
  error?: { code: string; message: string; retryable: boolean };
  /** index of the journal entry that recorded this step's read, for "evidence links to journal" */
  journalIndex?: number;
}

export interface ApprovalView {
  stepId: string;
  hash: string;
  shortHash: string;
  state: ApprovalState;
  expiresAt: string;
  /** ms until expiry for pending/approved; absent otherwise */
  remainingMs?: number;
  /**
   * The hash this approval replaced. Void: `previousHash` is the hash that was approved and `hash` is the hash of the
   * arguments as they are now. Re-issued pending: `hash` is current, `previousHash` is the one it replaced (equal when
   * the arguments did not change, as after a plain expiry).
   */
  previousHash?: string;
  previousShortHash?: string;
}

export interface GateView {
  stepId: string;
  server: string;
  tool: string;
  args: unknown;
  /** JSON Schema of the tool's model-visible input (no idempotency key), for the edit form */
  inputSchema?: unknown;
  policy: { decision: "approval" | "deny"; rule?: string; reasons: string[]; warnings: PolicyWarning[] };
  approval?: ApprovalView;
  /** false when policy denied the write: no approve control is shown */
  canApprove: boolean;
  canEdit: boolean;
  canReject: boolean;
  /** "Approve and hold" is offered (approve without sending, so the visitor can tamper or let the TTL run) */
  canHold: boolean;
  /** "Request approval again" is offered */
  canReissue: boolean;
  /** recorded runs prefill a read-only reject reason */
  recordedRejectReason?: string;
  /** true when rejecting here continues a recorded branch (R1b) */
  hasRecordedRejectBranch: boolean;
  /** false in recorded runs (reason is fixed) */
  rejectReasonEditable: boolean;
}

export interface EffectView {
  seq: number;
  key: string;
  server: string;
  tool: string;
  record: unknown;
  /** one-line text for the table */
  summary: string;
}

export interface JournalRowView {
  i: number;
  at: string;
  type: JournalType;
  stepId?: string;
  hash: string;
  shortHash: string;
  prev: string;
  /** redacted data */
  data: unknown;
  /** shows the approval stamp glyph in the row */
  carriesApprovalHash: boolean;
}

export interface BannerView {
  kind: "diverged" | "edited" | "crashed" | "denied" | "stopped" | "info" | "warning";
  text: string;
}

export interface RunView {
  runId: string;
  seq: number;
  status: RunStatus;
  statusReason?: string;
  source: Source;
  driver: DriverId;
  variant: Variant;
  recordedId?: RecordedId;
  request: string;
  /** e.g. "Recorded model decisions, live tools, live gate." */
  sourceLabel: string;
  plan: PlanStep[];
  steps: StepView[];
  gate: GateView | null;
  approvals: ApprovalView[];
  effects: EffectView[];
  /** effects per tool id, e.g. {"board.create_task": 1} */
  effectCounts: Record<string, number>;
  /** last 200 entries */
  journal: JournalRowView[];
  banners: BannerView[];
  crash: { armed?: "before_send" | "after_send"; pending?: "before_send" | "after_send"; canRetry: boolean; canArm: boolean };
  flaky?: { tool: string; failFirst: number };
  final?: {
    status: "done" | "stopped" | "insufficient_evidence";
    summary: string;
    evidence: { id: string; journalIndex?: number }[];
    actions: { tool: string; resultId: string }[];
    checksPassed: string[];
  };
  limits: { used: { modelSteps: number; toolCalls: number; reads: number; writes: number }; max: { modelSteps: number; toolCalls: number; reads: number; writes: number } };
  /** what the buttons may do now */
  can: { advance: boolean; retry: boolean; reset: boolean; tamper: boolean };
  diverged?: { stepId: string; expectedHash: string; actualHash: string };
  editedUnderRecording: boolean;
  /** severity of the issue the run is about, when known (display only) */
  targetSeverity?: Severity;
}

export interface RunResponse {
  sealed: string;
  view: RunView;
}
