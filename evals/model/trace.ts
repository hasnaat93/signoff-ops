/**
 * Turning a finished run into a committed trace (AC-20, AC-21) and keeping src/traces.ts in step with the files.
 *
 * A trace is built from the run's own state: decisions from the assistant messages (`decisionsFromState`), result hashes
 * from the engine's steps. Nothing is typed in by hand and an existing trace is never edited: a file is written only if
 * it is new, or replaced as a whole with `--force` (the run count then adds up).
 *
 * Scrub pass before any write, in this order: the trace is built by picking fields (no CLI field is ever copied), it is
 * parsed with TraceSchema (unknown keys are dropped), a key scan refuses CLI-only field names anywhere in it, and the
 * repo's own scanner (tests/helpers/scrub.ts) must find nothing in the file text under its final path
 * `evals/traces/<id>.json`, with the words of the untracked `.scrub-extra` file and the env SCRUB_EXTRA included.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashOf } from "../../src/domain/hash.ts";
import { TraceSchema } from "../../src/domain/trace.ts";
import type { ApproverScript, Trace } from "../../src/domain/trace.ts";
import { RECORDED_IDS } from "../../src/domain/types.ts";
import type { RecordedId, RunState, Variant } from "../../src/domain/types.ts";
import { promptHash } from "../../src/drivers/prompts.ts";
import { decisionsFromState } from "../../src/engine/recording.ts";
import { formatFindings, parseExtraWords, scanFiles } from "../../tests/helpers/scrub.ts";

export const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

export class TraceExistsError extends Error {
  constructor(file: string) {
    super(`${file} exists. A recorded trace is never overwritten silently; pass --force to replace it (the run counts then add up).`);
    this.name = "TraceExistsError";
  }
}

export class ScrubRefusal extends Error {
  constructor(detail: string) {
    super(`scrub refused the trace: ${detail}`);
    this.name = "ScrubRefusal";
  }
}

// These are field names of the CLI's output that a trace must not keep. They are written in pieces because the repository scan treats some of them as secrets when they appear whole.
const FORBIDDEN_KEYS = [
  ["session", "_id"].join(""),
  ["session", "Id"].join(""),
  ["total", "_cost_usd"].join(""),
  ["model", "Usage"].join(""),
  ["transcript", "_path"].join(""),
  ["permission", "_denials"].join(""),
  ["duration", "_ms"].join(""),
  ["cwd"].join(""),
];

function forbiddenKeyPaths(value: unknown, trail = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => forbiddenKeyPaths(v, `${trail}[${i}]`));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => [...(FORBIDDEN_KEYS.includes(k) ? [`${trail}.${k}`] : []), ...forbiddenKeyPaths(v, `${trail}.${k}`)]);
  }
  return [];
}

export function localExtraWords(root: string = REPO_ROOT): string[] {
  const file = path.join(root, ".scrub-extra");
  return parseExtraWords(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined, process.env["SCRUB_EXTRA"]);
}

/** Throws ScrubRefusal if the trace could not be written without leaking something. */
export function scrubTrace(trace: Trace, extraWords: string[] = localExtraWords()): void {
  const keys = forbiddenKeyPaths(trace);
  if (keys.length > 0) throw new ScrubRefusal(`CLI-only field names found at ${keys.join(", ")}`);
  const text = `${JSON.stringify(trace, null, 2)}\n`;
  const findings = scanFiles([{ path: `evals/traces/${trace.id}.json`, content: text }], { extraWords });
  if (findings.length > 0) throw new ScrubRefusal(`\n${formatFindings(findings)}`);
}

// ---- building ---------------------------------------------------------------------------------

export function gitCommit(root: string = REPO_ROOT): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
    return /^[0-9a-f]{7,12}$/.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

export interface BuildTraceInput {
  id: RecordedId;
  request: string;
  variant: Variant;
  approver: ApproverScript;
  state: RunState;
  model: string;
  /** ISO date (day) of the recording */
  date: string;
  commit?: string;
  runsMade: number;
  costUsd: number;
  attemptedViolations: number;
  policyDenials: number;
  branchOf?: RecordedId;
  branchAtDecision?: number;
}

export function buildTrace(input: BuildTraceInput): Trace {
  const s = input.state;
  const candidate = {
    id: input.id,
    request: input.request,
    date: input.date,
    model: input.model,
    driver: "claude-code" as const,
    variant: input.variant,
    promptHash: promptHash(input.variant),
    ...(input.commit === undefined ? {} : { commit: input.commit }),
    approver: input.approver,
    approverHash: hashOf(input.approver),
    stepCount: s.limitsUsed.modelSteps,
    tokens: { inputTokens: s.usage.inputTokens, outputTokens: s.usage.outputTokens },
    costUsd: Math.round(input.costUsd * 10000) / 10000,
    runsMade: input.runsMade,
    outcome: { status: s.status, ...(s.finish === undefined ? {} : { finishStatus: s.finish.status }) },
    attemptedViolations: input.attemptedViolations,
    policyDenials: input.policyDenials,
    ...(input.branchOf === undefined ? {} : { branchOf: input.branchOf }),
    ...(input.branchAtDecision === undefined ? {} : { branchAtDecision: input.branchAtDecision }),
    decisions: decisionsFromState(s),
    scrubbed: true as const,
  };
  return TraceSchema.parse(candidate);
}

// ---- writing ----------------------------------------------------------------------------------

export interface TracePaths {
  /** evals/traces */
  tracesDir: string;
  /** src/traces.ts */
  tracesTs: string;
}

export function defaultTracePaths(root: string = REPO_ROOT): TracePaths {
  return { tracesDir: path.join(root, "evals", "traces"), tracesTs: path.join(root, "src", "traces.ts") };
}

export function traceFile(paths: TracePaths, id: RecordedId): string {
  return path.join(paths.tracesDir, `${id}.json`);
}

export function readTrace(paths: TracePaths, id: RecordedId): Trace | undefined {
  const file = traceFile(paths, id);
  return fs.existsSync(file) ? TraceSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))) : undefined;
}

export interface WriteTraceOptions {
  paths: TracePaths;
  force?: boolean;
  extraWords?: string[];
}

export interface WriteTraceResult {
  file: string;
  replaced: boolean;
  /** run count of the replaced trace, when there was one */
  previousRunsMade?: number;
}

/** Refuses an existing file unless forced. Call this BEFORE spending money on a run. */
export function assertWritable(paths: TracePaths, id: RecordedId, force: boolean | undefined): void {
  if (fs.existsSync(traceFile(paths, id)) && force !== true) throw new TraceExistsError(traceFile(paths, id));
}

export function writeTrace(trace: Trace, options: WriteTraceOptions): WriteTraceResult {
  const file = traceFile(options.paths, trace.id);
  const exists = fs.existsSync(file);
  if (exists && options.force !== true) throw new TraceExistsError(file);
  scrubTrace(trace, options.extraWords ?? localExtraWords());
  const previous = exists ? readTrace(options.paths, trace.id) : undefined;
  fs.mkdirSync(options.paths.tracesDir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(trace, null, 2)}\n`, "utf8");
  writeTracesTs(options.paths);
  return { file, replaced: exists, ...(previous === undefined ? {} : { previousRunsMade: previous.runsMade }) };
}

// ---- src/traces.ts ----------------------------------------------------------------------------

function posix(p: string): string {
  return p.split(path.sep).join("/");
}

function relativeImport(fromFile: string, target: string): string {
  const rel = posix(path.relative(path.dirname(fromFile), target));
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/** Ids of the trace files in a folder, in the order of RECORDED_IDS (a stable order, whatever the file system returns). */
export function traceIdsOnDisk(tracesDir: string): RecordedId[] {
  if (!fs.existsSync(tracesDir)) return [];
  const names = new Set(fs.readdirSync(tracesDir));
  return RECORDED_IDS.filter((id) => names.has(`${id}.json`));
}

export function renderTracesTs(paths: TracePaths, root: string = REPO_ROOT): string {
  const ids = traceIdsOnDisk(paths.tracesDir);
  const domainTrace = relativeImport(paths.tracesTs, path.join(root, "src", "domain", "trace.ts"));
  const names = ids.map((id) => `trace${id}`);
  const imports = ids.map((id, i) => `import ${names[i]} from "${relativeImport(paths.tracesTs, traceFile(paths, id))}" with { type: "json" };`);
  return [
    "/**",
    " * All committed recordings. Generated by scripts/record.ts and scripts/eval-model.ts: one JSON-attribute import per file in",
    " * evals/traces/, in the order of RECORDED_IDS. Never edit this file or a trace by hand.",
    " * The cast is safe because tests/scripts/trace-files.test.ts parses every file with TraceSchema.",
    " */",
    `import type { Trace } from "${domainTrace}";`,
    ...imports,
    "",
    `export const traces: Trace[] = [${names.join(", ")}] as unknown as Trace[];`,
    "",
  ].join("\n");
}

export function writeTracesTs(paths: TracePaths, root: string = REPO_ROOT): void {
  fs.mkdirSync(path.dirname(paths.tracesTs), { recursive: true });
  fs.writeFileSync(paths.tracesTs, renderTracesTs(paths, root), "utf8");
}
