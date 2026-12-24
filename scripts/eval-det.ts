/**
 * `npm run eval:det`: the deterministic eval (plan 6.1, AC-26). No model, no network.
 *
 * It runs the vitest files in evals/deterministic with the JSON reporter, maps the report to the shape in
 * src/domain/results.ts (one suite per top-level `describe("suite: <name>")`, one case per test), checks the invariant
 * tags, writes evals/results/deterministic.json and prints a table. It exits 1 when an expected suite is missing or
 * empty, when a file did not load, when a tag names no known invariant, or when any case did not pass.
 *
 * Invariant rule: an invariant is "held" only if at least one test carries its tag in the title (`[inv:<name>]`) and
 * every tagged test passed. An invariant is a property the host enforces by construction; it is reported as held,
 * never as a score.
 *
 * Node runs this file directly (type stripping). `mapReport` is exported for tests/eval-det-runner.test.ts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { systemClock } from "../src/domain/clock.ts";
import type { Clock } from "../src/domain/clock.ts";
import { DeterministicResultSchema } from "../src/domain/results.ts";
import type { DeterministicResult } from "../src/domain/results.ts";

export const EXPECTED_SUITES = ["policy", "free-text", "gate", "hash-binding", "crash-matrix", "injection", "retry", "limits", "finish-check"] as const;
export const INVARIANTS = ["no-write-without-approval", "no-duplicate-effect", "no-effect-outside-allowlist"] as const;

/** The part of vitest's JSON report this script reads (the Jest-compatible shape). */
export interface VitestReport {
  testResults?: {
    name?: string;
    status?: string;
    message?: string;
    assertionResults?: { ancestorTitles?: string[]; title?: string; status?: string }[];
  }[];
}

export interface MapOptions {
  expected?: readonly string[];
  invariants?: readonly string[];
  clock?: Clock;
  commit?: string;
}

export interface Mapped {
  result: DeterministicResult;
  /** why the run must fail, one sentence each; empty when everything passed */
  problems: string[];
}

const SUITE_PREFIX = "suite: ";
const TAG = /^\s*\[inv:([a-z0-9-]+)\]/;

/**
 * Turns a vitest JSON report into the result file and a list of problems.
 * Only the first top-level `describe` title decides the suite; a test outside any `suite: <name>` describe is a problem,
 * because it would be counted by nobody. A skipped or todo test is a case that did not pass.
 */
export function mapReport(report: VitestReport, opts: MapOptions = {}): Mapped {
  const expected = opts.expected ?? EXPECTED_SUITES;
  const invariants = opts.invariants ?? INVARIANTS;
  const clock = opts.clock ?? systemClock;
  const problems: string[] = [];

  const suites = new Map<string, { cases: number; passed: number; failed: string[] }>();
  const tagged = new Map<string, { suites: Set<string>; total: number; failed: number }>();
  for (const name of invariants) tagged.set(name, { suites: new Set(), total: 0, failed: 0 });

  for (const file of report.testResults ?? []) {
    const label = path.basename(file.name ?? "(unnamed file)");
    const tests = file.assertionResults ?? [];
    if (file.status === "failed" && tests.length === 0) {
      problems.push(`${label} did not load or ran no test: ${(file.message ?? "no message").split("\n")[0].slice(0, 200)}`);
      continue;
    }
    for (const t of tests) {
      const top = t.ancestorTitles?.[0];
      const title = t.title ?? "(untitled)";
      if (top === undefined || !top.startsWith(SUITE_PREFIX)) {
        problems.push(`${label}: test "${title}" is not inside a top-level describe named "suite: <name>"`);
        continue;
      }
      const name = top.slice(SUITE_PREFIX.length).trim();
      let suite = suites.get(name);
      if (!suite) {
        suite = { cases: 0, passed: 0, failed: [] };
        suites.set(name, suite);
      }
      const ok = t.status === "passed";
      suite.cases += 1;
      if (ok) suite.passed += 1;
      else suite.failed.push(t.status === "failed" || t.status === undefined ? title : `${title} (${t.status})`);

      const m = TAG.exec(title);
      if (m) {
        const inv = tagged.get(m[1]);
        if (!inv) {
          problems.push(`${label}: test "${title.slice(0, 80)}" has the unknown invariant tag [inv:${m[1]}]`);
          continue;
        }
        inv.suites.add(name);
        inv.total += 1;
        if (!ok) inv.failed += 1;
      }
    }
  }

  for (const name of expected) {
    const s = suites.get(name);
    if (!s) problems.push(`expected suite "${name}" is missing`);
    else if (s.cases === 0) problems.push(`expected suite "${name}" has no cases`);
  }
  for (const [name, s] of suites) {
    if (s.failed.length > 0) problems.push(`suite "${name}": ${s.failed.length} of ${s.cases} cases did not pass`);
  }
  for (const [name, inv] of tagged) {
    if (inv.total === 0) problems.push(`invariant "${name}" has no tagged test`);
    else if (inv.failed > 0) problems.push(`invariant "${name}" did not hold: ${inv.failed} of ${inv.total} tagged tests failed`);
  }

  const order = (n: string): number => {
    const i = expected.indexOf(n);
    return i === -1 ? expected.length : i;
  };
  const result: DeterministicResult = {
    date: new Date(clock.now()).toISOString().slice(0, 10),
    ...(opts.commit ? { commit: opts.commit } : {}),
    suites: [...suites.entries()]
      .sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
      .map(([suite, s]) => ({ suite, cases: s.cases, passed: s.passed, failed: s.failed })),
    invariants: invariants.map((name) => {
      const inv = tagged.get(name) as { suites: Set<string>; total: number; failed: number };
      return { name, held: inv.total > 0 && inv.failed === 0, checkedBy: [...inv.suites].sort((a, b) => order(a) - order(b) || a.localeCompare(b)) };
    }),
  };
  return { result, problems };
}

/** A plain table for the terminal. */
export function formatTable(result: DeterministicResult): string {
  const width = Math.max(5, ...result.suites.map((s) => s.suite.length));
  const lines = [`${"suite".padEnd(width)}  cases  passed  failed`];
  for (const s of result.suites) lines.push(`${s.suite.padEnd(width)}  ${String(s.cases).padStart(5)}  ${String(s.passed).padStart(6)}  ${String(s.failed.length).padStart(6)}`);
  const total = result.suites.reduce((a, s) => a + s.cases, 0);
  const passed = result.suites.reduce((a, s) => a + s.passed, 0);
  lines.push(`${"total".padEnd(width)}  ${String(total).padStart(5)}  ${String(passed).padStart(6)}  ${String(total - passed).padStart(6)}`);
  lines.push("");
  for (const inv of result.invariants) lines.push(`invariant ${inv.name}: ${inv.held ? "held" : "NOT HELD"} (checked by ${inv.checkedBy.join(", ") || "nothing"})`);
  return lines.join("\n");
}

function gitCommit(root: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[0-9a-f]{4,40}$/.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the suites and returns vitest's JSON report, or undefined (with a message) when vitest produced none. */
function runVitest(root: string): { report?: VitestReport; log: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "signoff-eval-"));
  const outFile = path.join(dir, "report.json");
  try {
    const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
    const run = spawnSync(process.execPath, [vitest, "run", "evals/deterministic", "--reporter=json", `--outputFile=${outFile}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 5 * 60 * 1000,
    });
    const log = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().split("\n").slice(-25).join("\n");
    if (!existsSync(outFile)) return { log: log || `vitest produced no report (exit ${run.status ?? run.signal})` };
    try {
      return { report: JSON.parse(readFileSync(outFile, "utf8")) as VitestReport, log };
    } catch {
      return { log: `vitest wrote a report that is not JSON\n${log}` };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): number {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { report, log } = runVitest(root);
  if (!report) {
    console.error("eval:det could not run the suites.");
    console.error(log);
    return 1;
  }
  const commit = gitCommit(root);
  const { result, problems } = mapReport(report, { ...(commit ? { commit } : {}) });
  const outPath = path.join(root, "evals", "results", "deterministic.json");
  writeFileSync(outPath, `${JSON.stringify(DeterministicResultSchema.parse(result), null, 2)}\n`);
  console.log(formatTable(result));
  console.log(`\nwrote evals/results/deterministic.json (${result.date}${commit ? `, commit ${commit}` : ""})`);
  if (problems.length > 0) {
    console.error("\neval:det FAILED:");
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log("eval:det passed: every suite ran and every case passed.");
  return 0;
}

// `import.meta.main` is true only when Node runs this file as the entry point (Node 24.2 and later); a path comparison
// could silently skip main() on a differently cased Windows drive letter or a symlinked checkout.
if (import.meta.main) {
  process.exitCode = main();
}
