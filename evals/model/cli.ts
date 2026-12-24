/**
 * Argument handling shared by scripts/record.ts and scripts/eval-model.ts.
 *
 * Flags for tests only: --claude-bin, --claude-arg (repeatable), and the output locations --spend-file, --results-dir,
 * --traces-dir, --traces-ts. A fake `claude` executable may never write into this repo's real evals/ or src/: a
 * "recording" made by a fake would break the honesty rule, so that combination is refused.
 */
import path from "node:path";
import { SPEND_CAP_USD } from "../../src/domain/results.ts";
import { SpendLedger } from "./spend.ts";
import { REPO_ROOT, defaultTracePaths } from "./trace.ts";
import type { TracePaths } from "./trace.ts";
import type { RunnerConfig } from "./run.ts";

export interface CommonFlags {
  model?: string;
  effort?: string;
  claudeBin?: string;
  claudeArgs: string[];
  spendFile: string;
  resultsDir: string;
  paths: TracePaths;
  force: boolean;
}

export const COMMON_OPTIONS = {
  model: { type: "string" },
  effort: { type: "string" },
  force: { type: "boolean" },
  "claude-bin": { type: "string" },
  "claude-arg": { type: "string", multiple: true },
  "spend-file": { type: "string" },
  "results-dir": { type: "string" },
  "traces-dir": { type: "string" },
  "traces-ts": { type: "string" },
} as const;

type Values = Record<string, string | boolean | string[] | undefined>;

function str(v: Values[string]): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function commonFlags(values: Values): CommonFlags {
  const defaults = defaultTracePaths();
  const paths: TracePaths = {
    tracesDir: str(values["traces-dir"]) ?? defaults.tracesDir,
    tracesTs: str(values["traces-ts"]) ?? defaults.tracesTs,
  };
  const spendFile = str(values["spend-file"]) ?? path.join(REPO_ROOT, "evals", "results", "spend.json");
  const resultsDir = str(values["results-dir"]) ?? path.join(REPO_ROOT, "evals", "results");
  const claudeArgs = Array.isArray(values["claude-arg"]) ? values["claude-arg"] : [];
  const claudeBin = str(values["claude-bin"]);
  const flags: CommonFlags = { claudeArgs, spendFile, resultsDir, paths, force: values["force"] === true };
  const model = str(values["model"]);
  const effort = str(values["effort"]);
  if (model !== undefined) flags.model = model;
  if (effort !== undefined) flags.effort = effort;
  if (claudeBin !== undefined) flags.claudeBin = claudeBin;

  if (claudeBin !== undefined || claudeArgs.length > 0) {
    const protectedDirs = [path.join(REPO_ROOT, "evals"), path.join(REPO_ROOT, "src")];
    for (const out of [spendFile, resultsDir, paths.tracesDir, paths.tracesTs]) {
      if (protectedDirs.some((d) => inside(d, out))) {
        throw new Error("--claude-bin and --claude-arg are for tests: they may not write into this repo's evals/ or src/. Point --spend-file, --results-dir, --traces-dir and --traces-ts at a temporary folder.");
      }
    }
  }
  return flags;
}

export function runnerConfig(flags: CommonFlags, log: (line: string) => void): RunnerConfig {
  const ledger = SpendLedger.open({ file: flags.spendFile, capUsd: SPEND_CAP_USD });
  return {
    ledger,
    ...(flags.model === undefined ? {} : { model: flags.model }),
    ...(flags.effort === undefined ? {} : { effort: flags.effort }),
    ...(flags.claudeBin === undefined ? {} : { claudeBin: flags.claudeBin }),
    ...(flags.claudeArgs.length === 0 ? {} : { claudeArgs: flags.claudeArgs }),
    log,
  };
}
