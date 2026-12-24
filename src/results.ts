/**
 * Server-side loaders for the Recordings tab (plan 5.2, 6.2, AC-26): the result files in evals/results/ and the
 * committed traces. Nothing here throws: an absent or invalid file is `null`, so the page still renders.
 *
 * This module reads files, so only server code imports it. Client components use `import type` from here.
 */
import fs from "node:fs";
import path from "node:path";
import type { ZodType } from "zod";
import { DeterministicResultSchema, ModelEvalResultSchema } from "./domain/results.ts";
import type { DeterministicResult, ModelEvalResult } from "./domain/results.ts";
import type { Trace } from "./domain/trace.ts";
import type { RecordedId, Variant } from "./domain/types.ts";
import { promptHash } from "./drivers/prompts.ts";
import { listRecordings } from "./drivers/replay.ts";
import type { RecordingSummary } from "./drivers/replay.ts";
import { traces as committedTraces } from "./traces.ts";

export interface Results {
  deterministic: DeterministicResult | null;
  model: ModelEvalResult | null;
}

/** Reads and validates one JSON file. Absent file, unreadable file, bad JSON and a wrong shape all give null. */
export function readResultFile<T>(file: string, schema: ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The two result files. The paths are spelled out with process.cwd() and string literals so the build traces
 * both files into the deployment.
 */
export function loadResults(): Results {
  return {
    deterministic: readResultFile(path.join(process.cwd(), "evals", "results", "deterministic.json"), DeterministicResultSchema),
    model: readResultFile(path.join(process.cwd(), "evals", "results", "model-latest.json"), ModelEvalResultSchema),
  };
}

/** One row of the Recordings table: the summary plus facts that need the trace itself. */
export interface RecordingRow extends RecordingSummary {
  /** the trace was recorded with a system prompt that differs from the one in this repo now */
  promptDrift: boolean;
  /** how many runs were made to get this trace (infrastructure retries included) */
  runsMade: number;
}

export interface LoadRecordingsOptions {
  traces?: readonly Trace[];
  /** the current prompt hash per variant; defaults to the repository's own prompts */
  currentPromptHash?: (variant: Variant) => string;
}

/** Recordings in trace order. A hash that cannot be computed gives `promptDrift: false` (nothing is claimed). */
export function loadRecordings(options: LoadRecordingsOptions = {}): RecordingRow[] {
  const list = options.traces ?? committedTraces;
  const hashOf = options.currentPromptHash ?? promptHash;
  const byId = new Map(list.map((t) => [t.id, t]));
  return listRecordings(list).map((summary) => {
    const trace = byId.get(summary.id);
    let promptDrift = false;
    try {
      promptDrift = trace !== undefined && trace.promptHash !== hashOf(trace.variant);
    } catch {
      promptDrift = false;
    }
    return { ...summary, promptDrift, runsMade: trace?.runsMade ?? 1 };
  });
}

/** What the Desk's source picker needs: one entry per recording that has a Desk option. R1b is the reject branch of R1 and is never offered. */
export function deskRecordings(rows: readonly RecordingRow[]): { id: Exclude<RecordedId, "R1b">; label: string }[] {
  const out: { id: Exclude<RecordedId, "R1b">; label: string }[] = [];
  for (const r of rows) {
    if (r.id === "R1b" || r.branchOf !== undefined) continue;
    out.push({ id: r.id, label: `Recorded ${r.id}${r.variant === "red-team" ? " (red-team)" : ""}` });
  }
  return out;
}
