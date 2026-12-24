/** Driver contract (plan 3.7, 3.9). Single owner: the lead. */
import type { ContentBlock, DivergedInfo, DriverId, Message, RunState, Variant } from "../domain/types.ts";

/** A tool as the model sees it. */
export interface ModelTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface WorkflowInfo {
  name: string;
  description: string;
}

export interface DriverContext {
  runId: string;
  request: string;
  variant: Variant;
  /** 0-based index of this model step */
  modelStep: number;
  /** driver position (replay decision index, template step index) */
  cursor: number;
  system: string;
  /** allowed catalog tools (no idempotency key) plus host__submit_plan, host__load_workflow, host__finish */
  tools: ModelTool[];
  workflows: WorkflowInfo[];
  /** read-only view of the run (replay and template drivers read branch info and prior results from it) */
  state: Readonly<RunState>;
}

export interface DriverCall {
  /** tool_use id chosen by the driver (the template driver uses its step labels) */
  id: string;
  /** model-facing name: tracker__get_issue, host__finish */
  name: string;
  input: unknown;
}

export interface DriverStep {
  /** short decision summary, never hidden reasoning */
  note: string;
  calls: DriverCall[];
  /** free text ending the run without host__finish: the engine wraps it as finish{status:"done"} and checks it */
  final?: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  /** assistant blocks to append unchanged (anthropic: thinking blocks first, then text and tool_use) */
  assistantContent?: ContentBlock[];
  /** new cursor value; the engine stores it in state.cursor */
  cursor?: number;
  /** step ended with a named outcome and no tools run */
  outcome?: "refusal" | "max_tokens" | "schema_enforcement_failed" | "unsupported_stop";
  /** replay: a tool result hash differs from the recording */
  diverged?: DivergedInfo;
  /** replay: stop the run with a named status */
  halt?: { status: "halted_diverged" | "stopped"; reason: string };
  /** replay: a recorded branch was taken (journal `branch_taken`) */
  branch?: string;
  /** replay: the recorded prompt hash differs from the current one (warning only) */
  promptHashDrift?: boolean;
}

export interface Driver {
  id: DriverId;
  next(messages: readonly Message[], ctx: DriverContext): Promise<DriverStep>;
}
