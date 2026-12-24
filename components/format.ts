import type { RunStatus } from "../src/domain/types.ts";

/** First 8 hex characters: the form shown on stamps and in the journal. */
export function short8(hash: string | undefined): string {
  return (hash ?? "").slice(0, 8);
}

/** 9:42 style countdown from milliseconds. Never negative. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Long run ids are cut so the slip header never overflows a phone. */
export function shortRunId(runId: string): string {
  return runId.length > 10 ? `${runId.slice(0, 8)}…` : runId;
}

const STATUS_LABELS: Record<RunStatus, string> = {
  running: "Running",
  awaiting_approval: "Awaiting approval",
  crashed: "Crashed",
  done: "Done",
  stopped: "Stopped",
  stopped_check_failed: "Stopped: finish check failed",
  halted_diverged: "Halted: the tool results no longer match the recording",
  limit_steps: "Limit reached: model steps",
  limit_tools: "Limit reached: tool calls",
  limit_writes: "Limit reached: writes",
  limit_time: "Paused: time budget for one request used (Continue resumes)",
  limit_state: "Limit reached: state size",
  limit_journal: "Limit reached: journal length",
};

export function statusLabel(status: RunStatus): string {
  return STATUS_LABELS[status];
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Pretty JSON for display only. Never throws. */
export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "undefined";
  } catch {
    return "[unprintable]";
  }
}
