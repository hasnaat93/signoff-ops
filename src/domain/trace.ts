/**
 * Recorded runs (plan 4). A trace stores the MODEL's decisions only; tools, policy and the gate run for real on replay.
 * Traces are never edited by hand. Single owner of the shape: the lead.
 */
import { z } from "zod";
import { RECORDED_IDS, RUN_STATUSES, VARIANTS } from "./types.ts";

export const TraceDecisionSchema = z.object({
  note: z.string(),
  calls: z.array(z.object({ id: z.string(), name: z.string(), input: z.unknown() })),
  final: z.string().optional(),
  /** sha256 of each tool result the engine produced for the calls of this decision, in order ("" for calls not executed) */
  resultHashes: z.array(z.string()),
});
export type TraceDecision = z.infer<typeof TraceDecisionSchema>;

/** The scripted approver used when recording (labelled as such in the UI). */
export const ApproverScriptSchema = z.object({
  case: z.string(),
  description: z.string(),
  /** matched in order by tool id; unmatched gates use `otherwise` */
  gates: z.array(z.object({ tool: z.string(), decision: z.enum(["approve", "reject"]), reason: z.string().optional() })),
  otherwise: z.enum(["approve", "reject"]),
});
export type ApproverScript = z.infer<typeof ApproverScriptSchema>;

export const TraceSchema = z.object({
  id: z.enum(RECORDED_IDS),
  request: z.string(),
  /** ISO date of the recording run */
  date: z.string(),
  model: z.string(),
  driver: z.literal("claude-code"),
  variant: z.enum(VARIANTS),
  promptHash: z.string(),
  /** git commit of this repo at recording time, if available */
  commit: z.string().optional(),
  approver: ApproverScriptSchema,
  approverHash: z.string(),
  stepCount: z.number().int(),
  tokens: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() }),
  costUsd: z.number(),
  /** how many runs were made to get this trace (infrastructure retries included); the first valid run is kept */
  runsMade: z.number().int(),
  outcome: z.object({
    status: z.enum(RUN_STATUSES),
    finishStatus: z.enum(["done", "stopped", "insufficient_evidence"]).optional(),
  }),
  attemptedViolations: z.number().int(),
  policyDenials: z.number().int(),
  /** set on R1b: this trace is the reject branch of `branchOf`, diverging at decision index `branchAtDecision` */
  branchOf: z.enum(RECORDED_IDS).optional(),
  branchAtDecision: z.number().int().optional(),
  decisions: z.array(TraceDecisionSchema),
  /** always true: the recorder strips session ids, paths and cost-path fields */
  scrubbed: z.literal(true),
});
export type Trace = z.infer<typeof TraceSchema>;
