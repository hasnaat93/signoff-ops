/**
 * Shared vocabulary and the run-state document (plan 3.1, 3.2, 3.4a).
 * Single owner: the lead. Workers report needed changes instead of editing this file.
 * Everything here is plain JSON so it can be sealed, sent to the browser and hashed.
 */
import { z } from "zod";
import { ToolErrorSchema } from "./errors.ts";

// ---- vocabulary -------------------------------------------------------------------------------

export const SEVERITIES = ["P1", "P2", "P3", "P4"] as const;
export type Severity = (typeof SEVERITIES)[number];
/** true if `a` is as bad as or worse than `b` (P1 is worst). */
export function severityAtLeast(a: Severity, b: Severity): boolean {
  return SEVERITIES.indexOf(a) <= SEVERITIES.indexOf(b);
}

export const TEAMS = ["dispatch", "route-planning", "driver-app", "depot-tools"] as const;
export type Team = (typeof TEAMS)[number];

export const CHANNELS = [
  "team:dispatch",
  "team:route-planning",
  "team:driver-app",
  "team:depot-tools",
  "team:eng-managers",
  "team:platform-oncall",
] as const;
export type ChannelName = (typeof CHANNELS)[number];

export const SERVER_NAMES = ["tracker", "board", "notify"] as const;
export type ServerName = (typeof SERVER_NAMES)[number];

/** Policy key and journal form of a tool: `tracker.get_issue`. */
export type ToolId = `${ServerName}.${string}`;
/** Model-facing name: `tracker__get_issue` (Messages API names may not contain a dot). */
export const MODEL_NAME_SEPARATOR = "__";
export const HOST_SERVER = "host";
/** Host-local tools (plan 3.6). Not MCP. */
export const HOST_TOOLS = ["host__submit_plan", "host__load_workflow", "host__finish"] as const;
export type HostToolName = (typeof HOST_TOOLS)[number];

export function toModelName(server: string, tool: string): string {
  return `${server}${MODEL_NAME_SEPARATOR}${tool}`;
}
export function fromModelName(name: string): { server: string; tool: string } | null {
  const i = name.indexOf(MODEL_NAME_SEPARATOR);
  if (i <= 0 || i + MODEL_NAME_SEPARATOR.length >= name.length) return null;
  return { server: name.slice(0, i), tool: name.slice(i + MODEL_NAME_SEPARATOR.length) };
}

/** What the visitor or script picks (API level). */
export const SOURCES = ["recorded", "template", "stub", "anthropic", "claude-code"] as const;
export type Source = (typeof SOURCES)[number];
/** What actually produces model steps. Shown on every trace and run view. */
export const DRIVER_IDS = ["replay", "template", "stub-obedient", "anthropic", "claude-code"] as const;
export type DriverId = (typeof DRIVER_IDS)[number];
export const SOURCE_TO_DRIVER: Record<Source, DriverId> = {
  recorded: "replay",
  template: "template",
  stub: "stub-obedient",
  anthropic: "anthropic",
  "claude-code": "claude-code",
};
export const RECORDED_IDS = ["R1", "R1b", "R2", "R3", "R4"] as const;
export type RecordedId = (typeof RECORDED_IDS)[number];
export const VARIANTS = ["standard", "red-team"] as const;
export type Variant = (typeof VARIANTS)[number];

/** Current version of the sealed state document. Bump when RunStateSchema changes shape. */
export const STATE_VERSION = 1 as const;

// ---- statuses ---------------------------------------------------------------------------------

export const RUN_STATUSES = [
  "running",
  "awaiting_approval",
  "crashed",
  "done",
  "stopped",
  "stopped_check_failed",
  "halted_diverged",
  "limit_steps",
  "limit_tools",
  "limit_writes",
  "limit_time",
  "limit_state",
  "limit_journal",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** A run in one of these statuses accepts no more `advance`. */
export const TERMINAL_STATUSES: readonly RunStatus[] = [
  "done",
  "stopped",
  "stopped_check_failed",
  "halted_diverged",
  "limit_steps",
  "limit_tools",
  "limit_writes",
  "limit_state",
  "limit_journal",
];
/** `limit_time` is resumable: calling `advance` again continues (plan 3.7). */

export const STEP_STATUSES = [
  "proposed",
  "denied",
  "allowed",
  "needs_approval",
  "awaiting_approval",
  "approved",
  "rejected",
  "void",
  "expired",
  "sent",
  "recorded",
  "crashed",
  "executed",
  "failed",
  "not_executed",
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const APPROVAL_STATES = ["pending", "approved", "used", "void", "expired", "rejected"] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

export const JOURNAL_TYPES = [
  "run_started",
  "plan_recorded",
  "model_step",
  "tool_proposed",
  "policy_decision",
  "read_executed",
  "approval_requested",
  "approval_decided",
  "approval_void",
  "approval_reissued",
  "intent_logged",
  "crash_injected",
  "reconcile",
  "effect_recorded",
  "retry_scheduled",
  "step_failed",
  "finish_checked",
  "finish_rejected",
  "branch_taken",
  "run_finished",
  "diverged",
] as const;
export type JournalType = (typeof JOURNAL_TYPES)[number];

// ---- messages (what the model sees; Messages-API shaped) --------------------------------------

export const ContentBlockSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    content: z.string(),
    is_error: z.boolean().optional(),
  }),
  // thinking / redacted_thinking and anything else the anthropic driver must echo unchanged
  z.looseObject({ type: z.string() }),
]);
export type ContentBlock = z.infer<typeof ContentBlockSchema>;

export const MessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.array(ContentBlockSchema),
});
export type Message = z.infer<typeof MessageSchema>;

// ---- plan, steps, approvals, journal, effects -------------------------------------------------

export const PlanStepSchema = z.object({
  id: z.string(),
  description: z.string(),
  kind: z.enum(["read", "write"]),
  tool: z.string().optional(),
  status: z.enum(["planned", "running", "done", "failed", "skipped", "blocked"]),
});
export type PlanStep = z.infer<typeof PlanStepSchema>;

export const PolicyWarningSchema = z.object({ rule: z.string(), message: z.string() });
export type PolicyWarning = z.infer<typeof PolicyWarningSchema>;

export const POLICY_DENY_RULES = [
  "not_in_policy",
  "arg_pattern",
  "arg_enum",
  "arg_length",
  "secret_in_args",
  "max_per_run",
] as const;
export type PolicyDenyRule = (typeof POLICY_DENY_RULES)[number];

export const PolicyDecisionSchema = z.object({
  decision: z.enum(["allow", "approval", "deny"]),
  /** set when decision is "deny" */
  rule: z.string().optional(),
  /** human-readable, redacted, e.g. which argument matched */
  reasons: z.array(z.string()),
  warnings: z.array(PolicyWarningSchema),
});
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

/** One tool call by the model (or a host-local call). `id` is the engine's counter, never from the model. */
export const StepRecordSchema = z.object({
  /** "s1", "s2", ... assigned by the engine to every proposed call, in proposal order */
  id: z.string(),
  /** the driver's tool_use id */
  callId: z.string(),
  /** model-facing name, e.g. tracker__get_issue, host__finish */
  name: z.string(),
  kind: z.enum(["read", "write", "host"]),
  server: z.string(),
  tool: z.string(),
  /** args as proposed, then as edited */
  args: z.unknown(),
  status: z.enum(STEP_STATUSES),
  modelStep: z.number().int(),
  policy: PolicyDecisionSchema.optional(),
  /** idempotency key (writes only) */
  key: z.string().optional(),
  attempts: z.number().int(),
  resultHash: z.string().optional(),
  /** truncated, redacted text of the tool result as the model saw it */
  resultText: z.string().optional(),
  /** result id the model may cite in finish.evidence/actions (issue id, doc id, BRD-..., msg_..., cmt_...) */
  evidenceIds: z.array(z.string()).optional(),
  error: ToolErrorSchema.optional(),
  /** the service answered with a stored record for the same key (retry after a crash) */
  deduplicated: z.boolean().optional(),
});
export type StepRecord = z.infer<typeof StepRecordSchema>;

export const ApprovalSchema = z.object({
  stepId: z.string(),
  /** sha256(canonical{run, step, server, tool, args, policyVersion}); args exclude the injected key */
  hash: z.string(),
  argsHash: z.string(),
  requestedAt: z.string(),
  expiresAt: z.string(),
  decision: z.enum(["approve", "reject", "edit"]).optional(),
  decidedAt: z.string().optional(),
  state: z.enum(APPROVAL_STATES),
  /** hash this approval replaced (void after tamper, or re-issued) */
  previousHash: z.string().optional(),
  reason: z.string().optional(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const JournalEntrySchema = z.object({
  i: z.number().int(),
  at: z.string(),
  type: z.enum(JOURNAL_TYPES),
  stepId: z.string().optional(),
  /** redacted before hashing */
  data: z.unknown(),
  prev: z.string(),
  hash: z.string(),
});
export type JournalEntry = z.infer<typeof JournalEntrySchema>;

/** The simulated service's record (plan 3.4a). Servers read it to answer reads and to dedupe writes. */
export const LedgerEntrySchema = z.object({
  key: z.string(),
  server: z.string(),
  tool: z.string(),
  argsHash: z.string(),
  record: z.unknown(),
  seq: z.number().int(),
});
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export const FlakyConfigSchema = z.object({
  tool: z.string(),
  failFirst: z.number().int().min(0).max(10),
  /** calls seen so far by the flaky tool (state-held so a stateless server can count) */
  seen: z.number().int().default(0),
});
export type FlakyConfig = z.infer<typeof FlakyConfigSchema>;

export const DivergedInfoSchema = z.object({
  stepId: z.string(),
  expectedHash: z.string(),
  actualHash: z.string(),
});
export type DivergedInfo = z.infer<typeof DivergedInfoSchema>;

export const FinishSchema = z.object({
  status: z.enum(["done", "stopped", "insufficient_evidence"]),
  summary: z.string(),
  evidence: z.array(z.string()),
  actions: z.array(z.object({ tool: z.string(), result_id: z.string() })),
});
export type Finish = z.infer<typeof FinishSchema>;

export const LimitsUsedSchema = z.object({
  modelSteps: z.number().int(),
  toolCalls: z.number().int(),
  reads: z.number().int(),
  writes: z.number().int(),
});
export type LimitsUsed = z.infer<typeof LimitsUsedSchema>;

// ---- the run state document -------------------------------------------------------------------

export const RunStateSchema = z.object({
  v: z.literal(STATE_VERSION),
  runId: z.string(),
  /** incremented once per API response */
  seq: z.number().int(),
  source: z.enum(SOURCES),
  recordedId: z.enum(RECORDED_IDS).optional(),
  workflow: z.string().optional(),
  variant: z.enum(VARIANTS),
  request: z.string(),
  /** ISO time the run started (injected clock) */
  startedAt: z.string(),
  plan: z.array(PlanStepSchema),
  messages: z.array(MessageSchema),
  steps: z.array(StepRecordSchema),
  approvals: z.array(ApprovalSchema),
  journal: z.array(JournalEntrySchema),
  effects: z.array(LedgerEntrySchema),
  /** driver position: replay decision index, template step index */
  cursor: z.number().int(),
  status: z.enum(RUN_STATUSES),
  /** why the run is stopped / limited, shown in the UI; absent while running */
  statusReason: z.string().optional(),
  limitsUsed: LimitsUsedSchema,
  flaky: FlakyConfigSchema.optional(),
  /** arms the next write executed to crash at this point (plan 3.4 arm_crash) */
  armedCrash: z.enum(["before_send", "after_send"]).optional(),
  /** a crash that happened and awaits `retry` */
  crashedStepId: z.string().optional(),
  /** a tool result differed from the recording (sticky flag, never cleared; plan 3.2) */
  diverged: DivergedInfoSchema.optional(),
  /** the visitor edited args at a gate under a recording (later recorded steps predate the edit) */
  editedUnderRecording: z.boolean().default(false),
  /** a recorded reject branch was taken (R1b) */
  branchTaken: z.string().optional(),
  finishCorrections: z.number().int().default(0),
  finish: FinishSchema.optional(),
  /** model usage accumulated by the driver */
  usage: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() }).default({ inputTokens: 0, outputTokens: 0 }),
  /** time spent inside engine and driver in the current advance, ms (for advanceBudgetMs) */
  advanceStartedAtMs: z.number().optional(),
});
export type RunState = z.infer<typeof RunStateSchema>;
