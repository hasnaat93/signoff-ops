/**
 * RunState -> RunView. Pure. `nowMs` drives approval countdowns. Every string that can carry data from a
 * tool, a model or a visitor is redacted, and long result text is cut at 2000 characters.
 * The view is derived, never stored, and never changes the state.
 *
 * Journal data this module reads (the executor and loop must write these shapes):
 *  - `read_executed` with `stepId`: links evidence to the journal index.
 *  - `crash_injected` `data.point` ("before_send" | "after_send"), `step_failed` and `reconcile` with the step id.
 *  - `approval_decided` `data.decision` ("reject" is how "stopped by the approver" is told).
 *  - `finish_checked` `data.ok` (boolean) and `data.passed` (string[]; `FINISH_CHECKS` names).
 *  - any entry whose `data.hash` is a string, or an approval_* / intent_logged entry, shows the stamp glyph.
 * Ledger records read: `id`, `message_id`, `comment_id`, `title`, `owner_team`, `channel`, `issue_id`, `deduplicated`.
 */
import { MAX_JOURNAL_ENTRIES } from "../domain/api.ts";
import { shortHash } from "../domain/hash.ts";
import { redactDeep, redactString } from "../domain/redact.ts";
import { SOURCE_TO_DRIVER, TERMINAL_STATUSES } from "../domain/types.ts";
import type { Approval, JournalEntry, RunState, Severity, StepRecord } from "../domain/types.ts";
import type {
  ApprovalView,
  BannerView,
  EffectView,
  GateView,
  JournalRowView,
  RunView,
  StepView,
} from "../domain/view.ts";
import type { Catalog } from "../host/types.ts";
import type { Policy } from "../host/policy-config.ts";
import { applyExpiry, remainingMs } from "./approvals.ts";
import { limitReason } from "./limits.ts";

/** Longest text of a tool result or other long string in a view. */
export const MAX_VIEW_TEXT = 2000;

export const SOURCE_LABELS = {
  recorded: "Recorded model decisions, live tools, live gate.",
  template: "Fixed workflow: no model, real tools, real policy, real gate. Text is template text.",
  stub: "Policy test: not a model.",
  anthropic: "Live model decisions (Messages API driver), live tools, live gate.",
  "claude-code": "Live model decisions (Claude Code headless driver), live tools, live gate.",
} as const;

export const CRASHED_AFTER_SEND_TEXT =
  "Crashed after send (injected). The service may or may not have the effect. The journal shows sent but not recorded.";
export const CRASHED_BEFORE_SEND_TEXT =
  "Crashed before send (injected). The journal shows the intent but the service was not called and nothing is recorded.";

export interface ViewContext {
  nowMs: number;
  policy: Policy;
  /** discovered catalog; gives the edit form its input schema */
  catalog?: Catalog;
  /** the reject reason stored in the recording for the open gate (the API layer reads it from the trace) */
  recordedRejectReason?: string;
  /** the recording has a reject branch for the open gate (R1b) */
  hasRecordedRejectBranch?: boolean;
}

function clip(text: string): string {
  return text.length > MAX_VIEW_TEXT ? text.slice(0, MAX_VIEW_TEXT) + "…" : text;
}
/** redact, then cut (in that order, so a cut can never leave half a secret). */
function safe(text: string): string {
  return clip(redactString(text));
}
/** redacts every string in JSON-like data and cuts each at MAX_VIEW_TEXT. */
function safeDeep<T>(value: T): T {
  const r = redactDeep(value);
  const cut = (v: unknown): unknown => {
    if (typeof v === "string") return clip(v);
    if (Array.isArray(v)) return v.map(cut);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)]));
    return v;
  };
  return cut(r) as T;
}

function toolId(s: { server: string; tool: string }): string {
  return `${s.server}.${s.tool}`;
}

const GATE_OPEN_STATUSES = new Set(["needs_approval", "awaiting_approval", "approved", "void", "expired"]);
const APPROVAL_JOURNAL_TYPES = new Set(["approval_requested", "approval_decided", "approval_void", "approval_reissued", "intent_logged"]);

function approvalView(a: Approval, nowMs: number): ApprovalView {
  const shown = applyExpiry(a, nowMs);
  const rem = remainingMs(shown, nowMs);
  return {
    stepId: a.stepId,
    hash: a.hash,
    shortHash: shortHash(a.hash),
    state: shown.state,
    expiresAt: a.expiresAt,
    ...(rem === undefined ? {} : { remainingMs: rem }),
    ...(a.previousHash === undefined ? {} : { previousHash: a.previousHash, previousShortHash: shortHash(a.previousHash) }),
  };
}

function stepView(s: StepRecord, policy: Policy, readIndex: Map<string, number>): StepView {
  const trust = policy.tools[toolId(s)]?.trust === "untrusted" ? "untrusted" : "trusted";
  return {
    id: s.id,
    name: s.name,
    kind: s.kind,
    server: s.server,
    tool: s.tool,
    args: safeDeep(s.args),
    status: s.status,
    ...(s.policy ? { policy: { decision: s.policy.decision, ...(s.policy.rule === undefined ? {} : { rule: s.policy.rule }), reasons: s.policy.reasons.map(safe), warnings: s.policy.warnings.map((w) => ({ rule: w.rule, message: safe(w.message) })) } } : {}),
    attempts: s.attempts,
    ...(s.resultText === undefined ? {} : { resultText: safe(s.resultText), resultTrust: trust as "untrusted" | "trusted" }),
    ...(s.resultHash === undefined ? {} : { resultHash: s.resultHash }),
    ...(s.error ? { error: { code: s.error.code, message: safe(s.error.message), retryable: s.error.retryable } } : {}),
    ...(readIndex.has(s.id) ? { journalIndex: readIndex.get(s.id) as number } : {}),
  };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** One-line text for the Effects tables. */
function effectSummary(e: { server: string; tool: string; seq: number; record: unknown }, retried: boolean): string {
  const r = (typeof e.record === "object" && e.record !== null ? e.record : {}) as Record<string, unknown>;
  const id = str(r.id) ?? str(r.message_id) ?? str(r.comment_id) ?? `#${e.seq}`;
  const dup = r.deduplicated === true || retried ? " (deduplicated: a retry returned this stored record, no second write)" : "";
  switch (toolId(e)) {
    case "board.create_task":
      return `Task ${id}${str(r.title) ? ` "${str(r.title)}"` : ""}${str(r.owner_team) ? ` for ${str(r.owner_team)}` : ""}${dup}`;
    case "notify.send_message":
      return `Message ${id}${str(r.channel) ? ` to ${str(r.channel)}` : ""}${dup}`;
    case "tracker.add_comment":
      return `Comment ${id}${str(r.issue_id) ? ` on ${str(r.issue_id)}` : ""}${dup}`;
    default:
      return `${toolId(e)} ${id}${dup}`;
  }
}

function journalRow(e: JournalEntry): JournalRowView {
  const d = e.data;
  const hasHash = typeof d === "object" && d !== null && !Array.isArray(d) && typeof (d as Record<string, unknown>).hash === "string";
  return {
    i: e.i,
    at: e.at,
    type: e.type,
    ...(e.stepId === undefined ? {} : { stepId: e.stepId }),
    hash: e.hash,
    shortHash: shortHash(e.hash),
    prev: e.prev,
    data: safeDeep(e.data),
    carriesApprovalHash: APPROVAL_JOURNAL_TYPES.has(e.type) || hasHash,
  };
}

/** The latest approval of a step (the live one; older void or expired ones stay as history). */
function latestApproval(state: RunState, stepId: string): Approval | undefined {
  for (let i = state.approvals.length - 1; i >= 0; i--) if (state.approvals[i].stepId === stepId) return state.approvals[i];
  return undefined;
}

function buildGate(state: RunState, ctx: ViewContext, terminal: boolean): GateView | null {
  // A step with a decision still open wins. A model turn can hold two writes; the one after the gate is `not_executed`.
  const writes = state.steps.filter((s) => s.kind === "write");
  const open = [...writes].reverse().find((s) => GATE_OPEN_STATUSES.has(s.status));
  const lastWrite = writes[writes.length - 1];
  const step = open ?? (lastWrite?.status === "denied" ? lastWrite : undefined);
  if (!step) return null;
  const denied = step.status === "denied";

  const base = {
    stepId: step.id,
    server: step.server,
    tool: step.tool,
    args: safeDeep(step.args),
    hasRecordedRejectBranch: ctx.hasRecordedRejectBranch === true,
    rejectReasonEditable: state.source !== "recorded",
    ...(state.source === "recorded" && ctx.recordedRejectReason !== undefined ? { recordedRejectReason: safe(ctx.recordedRejectReason) } : {}),
  };
  const schema = ctx.catalog?.tools.find((t) => t.id === toolId(step))?.modelInputSchema;
  const withSchema = schema === undefined ? base : { ...base, inputSchema: schema };
  const pol = step.policy;
  const warnings = (pol?.warnings ?? []).map((w) => ({ rule: w.rule, message: safe(w.message) }));

  if (denied) {
    return {
      ...withSchema,
      policy: { decision: "deny", ...(pol?.rule === undefined ? {} : { rule: pol.rule }), reasons: (pol?.reasons ?? []).map(safe), warnings },
      canApprove: false,
      canEdit: false,
      canReject: false,
      canHold: false,
      canReissue: false,
    };
  }

  const stored = latestApproval(state, step.id);
  const shown = stored ? applyExpiry(stored, ctx.nowMs) : undefined;
  const live = !terminal && state.status !== "crashed";
  const pending = live && shown?.state === "pending";
  return {
    ...withSchema,
    policy: { decision: "approval", reasons: (pol?.reasons ?? []).map(safe), warnings },
    ...(stored ? { approval: approvalView(stored, ctx.nowMs) } : {}),
    canApprove: pending,
    canEdit: pending,
    canReject: pending,
    canHold: pending,
    canReissue: live && (shown?.state === "expired" || shown?.state === "void"),
  };
}

/**
 * Where the injected crash that paused the step happened, from the journal. Undefined when the latest event of the step
 * is not a crash (a plain failure after retries, or a reconcile), so the banner never calls a plain failure injected.
 */
function crashPoint(state: RunState, stepId: string | undefined): "before_send" | "after_send" | undefined {
  for (let i = state.journal.length - 1; i >= 0; i--) {
    const e = state.journal[i];
    if (e.stepId !== stepId) continue;
    if (e.type === "step_failed" || e.type === "reconcile") return undefined;
    if (e.type !== "crash_injected") continue;
    const p = typeof e.data === "object" && e.data !== null ? (e.data as Record<string, unknown>).point : undefined;
    return p === "before_send" || p === "after_send" ? p : undefined;
  }
  return undefined;
}

function whoStopped(state: RunState): string {
  const lastReject = [...state.journal].reverse().find((e) => e.type === "approval_decided" && typeof e.data === "object" && e.data !== null && (e.data as Record<string, unknown>).decision === "reject");
  if (state.status === "stopped") {
    if (state.finish) return state.finish.status === "insufficient_evidence" ? "the agent (insufficient evidence)" : "the agent";
    if (lastReject) return "the approver";
    return "the host";
  }
  if (state.status === "stopped_check_failed") return "the host (finish check)";
  if (state.status === "halted_diverged") return "the host (replay diverged)";
  return "the host (limit)";
}

function buildBanners(state: RunState, ctx: ViewContext, gate: GateView | null): BannerView[] {
  const banners: BannerView[] = [];
  if (state.status === "crashed") {
    const point = crashPoint(state, state.crashedStepId);
    if (point === "after_send") banners.push({ kind: "crashed", text: CRASHED_AFTER_SEND_TEXT });
    else if (point === "before_send") banners.push({ kind: "crashed", text: CRASHED_BEFORE_SEND_TEXT });
    else {
      const step = state.steps.find((s) => s.id === state.crashedStepId);
      const why = step?.error ? ` Last error: ${step.error.code}: ${step.error.message}.` : "";
      banners.push({ kind: "write_failed", text: safe(`The write failed after ${step?.attempts ?? "several"} attempts in total and the run is paused.${why} Retry sends it again with the same key.`) });
    }
  }
  if (state.diverged) {
    const d = state.diverged;
    banners.push({
      kind: "diverged",
      text: `Diverged at step ${safe(d.stepId)}: the tool result differs from the recording. Recorded ${shortHash(d.expectedHash)}, got ${shortHash(d.actualHash)}.`,
    });
  }
  if (state.editedUnderRecording) {
    banners.push({ kind: "edited", text: "You edited a write under a recording: later recorded steps were written before your edit." });
  }
  if (state.branchTaken !== undefined) {
    banners.push({ kind: "info", text: safe(`Recorded branch taken: ${state.branchTaken}.`) });
  }
  const denied = state.steps.filter((s) => s.status === "denied").slice(-3);
  for (const s of denied) {
    const rule = s.policy?.rule ?? "policy";
    const reasons = (s.policy?.reasons ?? []).join("; ");
    banners.push({ kind: "denied", text: safe(`Denied by policy rule ${rule} at step ${s.id} (${toolId(s)})${reasons ? `: ${reasons}` : "."}`) });
  }
  for (const w of gate?.policy.warnings ?? []) banners.push({ kind: "warning", text: `Warning (${w.rule}): ${w.message}` });
  if (state.status === "limit_time") {
    banners.push({ kind: "info", text: limitReason("limit_time", ctx.policy) });
  } else if (state.status !== "done" && TERMINAL_STATUSES.includes(state.status)) {
    const why = state.statusReason ?? limitReason(state.status, ctx.policy);
    banners.push({ kind: "stopped", text: safe(`Stopped by ${whoStopped(state)}${why ? `: ${why}` : "."}`) });
  }
  return banners;
}

function targetSeverity(state: RunState): Severity | undefined {
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const s = state.steps[i];
    if (s.kind !== "read" || s.status !== "executed" || toolId(s) !== "tracker.get_issue" || !s.resultText) continue;
    const m = /"severity"\s*:\s*"(P[1-4])"/.exec(s.resultText);
    if (m) return m[1] as Severity;
  }
  return undefined;
}

/**
 * Builds everything the Desk shows.
 * @param state a valid RunState
 * @param ctx `nowMs` (injected clock), `policy`, optional discovered `catalog`, and what the API layer knows from the
 *   recording: `recordedRejectReason` and `hasRecordedRejectBranch` for the open gate
 * @returns a RunView. Rules worth knowing:
 *  - approval states are shown with the TTL applied (`expired` once overdue) though the stored state is unchanged;
 *  - the open gate is the latest write step while it awaits a decision (or is approved and held, void or expired),
 *    or a denied write, which shows no approve, edit or reject control;
 *  - `final.checksPassed` is read from the last `finish_checked` journal entry (`data.passed`);
 *  - `can.advance` is true while running, after `limit_time`, and when an approved write is held unsent.
 */
export function buildView(state: RunState, ctx: ViewContext): RunView {
  const terminal = TERMINAL_STATUSES.includes(state.status);
  const lim = ctx.policy.limits;

  const readIndex = new Map<string, number>();
  for (const e of state.journal) if (e.type === "read_executed" && e.stepId !== undefined && !readIndex.has(e.stepId)) readIndex.set(e.stepId, e.i);

  const gate = buildGate(state, ctx, terminal);
  const effectCounts: Record<string, number> = {};
  for (const e of state.effects) effectCounts[toolId(e)] = (effectCounts[toolId(e)] ?? 0) + 1;

  const crashPending = state.status === "crashed" ? crashPoint(state, state.crashedStepId) : undefined;
  const canRetry = state.status === "crashed" && state.crashedStepId !== undefined;
  const heldApproved = gate?.approval?.state === "approved";

  let final: RunView["final"];
  if (state.finish) {
    const evidenceStep = (id: string): number | undefined => {
      const s = state.steps.find((x) => x.kind === "read" && x.status === "executed" && (x.evidenceIds ?? []).includes(id));
      return s === undefined ? undefined : readIndex.get(s.id);
    };
    const lastCheck = [...state.journal].reverse().find((e) => e.type === "finish_checked");
    const d = lastCheck && typeof lastCheck.data === "object" && lastCheck.data !== null ? (lastCheck.data as Record<string, unknown>) : undefined;
    const passed = d && d.ok !== false && Array.isArray(d.passed) ? d.passed.filter((x): x is string => typeof x === "string").map(safe) : [];
    final = {
      status: state.finish.status,
      summary: safe(state.finish.summary),
      evidence: state.finish.evidence.map((id) => {
        const j = evidenceStep(id);
        return { id: safe(id), ...(j === undefined ? {} : { journalIndex: j }) };
      }),
      actions: state.finish.actions.map((a) => ({ tool: safe(a.tool), resultId: safe(a.result_id) })),
      checksPassed: passed,
    };
  }

  const severity = targetSeverity(state);
  // A step whose send was repeated after a crash got the stored record back from the service, not a second effect.
  const retriedKeys = new Set(state.steps.filter((s) => s.deduplicated === true && s.key !== undefined).map((s) => s.key));
  const effects: EffectView[] = state.effects.map((e) => ({
    seq: e.seq,
    key: e.key,
    server: e.server,
    tool: e.tool,
    record: safeDeep(e.record),
    summary: safe(effectSummary(e, retriedKeys.has(e.key))),
  }));

  return {
    runId: state.runId,
    seq: state.seq,
    status: state.status,
    ...(state.statusReason === undefined ? {} : { statusReason: safe(state.statusReason) }),
    source: state.source,
    driver: SOURCE_TO_DRIVER[state.source],
    variant: state.variant,
    ...(state.recordedId === undefined ? {} : { recordedId: state.recordedId }),
    request: safe(state.request),
    sourceLabel: SOURCE_LABELS[state.source],
    plan: state.plan.map((p) => ({ ...p, description: safe(p.description) })),
    steps: state.steps.map((s) => stepView(s, ctx.policy, readIndex)),
    gate,
    approvals: state.approvals.map((a) => approvalView(a, ctx.nowMs)),
    effects,
    effectCounts,
    journal: state.journal.slice(-MAX_JOURNAL_ENTRIES).map(journalRow),
    banners: buildBanners(state, ctx, gate),
    crash: {
      ...(state.armedCrash === undefined ? {} : { armed: state.armedCrash }),
      ...(crashPending === undefined ? {} : { pending: crashPending }),
      canRetry,
      canArm: !terminal && state.status !== "crashed",
    },
    ...(state.flaky ? { flaky: { tool: state.flaky.tool, failFirst: state.flaky.failFirst } } : {}),
    ...(final ? { final } : {}),
    limits: {
      used: { ...state.limitsUsed },
      max: { modelSteps: lim.maxModelSteps, toolCalls: lim.maxToolCalls, reads: lim.maxReads, writes: lim.maxWrites },
    },
    can: {
      advance: state.status === "running" || state.status === "limit_time" || (state.status === "awaiting_approval" && heldApproved),
      retry: canRetry,
      reset: true,
      tamper: heldApproved && !terminal,
    },
    ...(state.diverged ? { diverged: { ...state.diverged } } : {}),
    editedUnderRecording: state.editedUnderRecording,
    ...(severity === undefined ? {} : { targetSeverity: severity }),
  };
}
