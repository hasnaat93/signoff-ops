/**
 * Model-in-the-loop eval (plan 6.2): node scripts/eval-model.ts [--case E1,E3] [--n 3] [--dry-run] [--record-run1] [--append] [--force]
 *
 * --dry-run prints the cases, n and the cost estimate and calls no model (it creates no file).
 * --record-run1 saves run 1 of E1 to E4 as the recordings R1 to R4 (refused up front if a trace exists, unless --force).
 * --append adds the selected cases to today's model-<date>.json (one case per command; same n, model and prompt; never with --force).
 * Writes evals/results/model-<date>.json and copies it to model-latest.json. Spending is limited by the ledger in
 * evals/results/spend.json (US$4.50 across recording and eval). Failures are published as they are.
 */
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { SPEND_CAP_USD } from "../src/domain/results.ts";
import { CLAUDE_CODE_DEFAULTS } from "../src/drivers/claude-code.ts";
import { COMMON_OPTIONS, commonFlags, runnerConfig } from "../evals/model/cli.ts";
import { formatPlan, planEval, runEval, selectCases } from "../evals/model/eval.ts";
import { SpendLedger } from "../evals/model/spend.ts";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { ...COMMON_OPTIONS, case: { type: "string" }, n: { type: "string" }, "dry-run": { type: "boolean" }, "record-run1": { type: "boolean" }, append: { type: "boolean" } },
  });
  if (values.append === true && values.force === true) {
    console.error("--append and --force cannot be combined (--force also replaces traces)");
    return 2;
  }
  const n = values.n === undefined ? 3 : Number(values.n);
  if (!Number.isInteger(n) || n < 1 || n > 10) {
    console.error("--n must be a whole number from 1 to 10");
    return 2;
  }
  const cases = selectCases(values.case);
  const flags = commonFlags(values);
  const model = flags.model ?? CLAUDE_CODE_DEFAULTS.model;
  const effort = flags.effort ?? CLAUDE_CODE_DEFAULTS.effort;

  if (values["dry-run"] === true) {
    const stored = SpendLedger.peek(flags.spendFile);
    const plan = planEval(cases, n, { totalUsd: stored?.totalUsd ?? 0.1, capUsd: stored?.capUsd ?? SPEND_CAP_USD });
    console.log(formatPlan(plan, model, effort));
    if (stored === undefined) console.log("Ledger: no spend.json yet; it will start with the US$0.10 development-smoke estimate.");
    return 0;
  }

  const runner = runnerConfig(flags, (line) => console.error(line));
  const out = await runEval({
    cases,
    n,
    runner,
    resultsDir: flags.resultsDir,
    paths: flags.paths,
    ...(values["record-run1"] === true ? { recordRun1: true } : {}),
    force: flags.force,
    ...(values.append === true ? { append: true } : {}),
  });
  for (const c of out.result.cases) {
    const passed = c.runs.filter((r) => r.pass).length;
    console.log(`${c.case}: ${passed} of ${c.runs.length} runs passed${c.runs.length < n ? ` (${n - c.runs.length} not completed)` : ""}`);
    for (const r of c.runs.filter((x) => !x.pass)) console.log(`  run ${r.run} failed: ${r.failedChecks.join("; ")}`);
  }
  console.log(`results: ${out.file} (copied to model-latest.json); cost US$${out.result.costUsd}; ledger US$${runner.ledger.totalUsd.toFixed(4)} of US$${runner.ledger.capUsd.toFixed(2)}`);
  for (const r of out.recorded) console.log(`recorded ${r}`);
  for (const r of out.notSaved) console.error(`recording not saved: ${r}`);
  if (out.unscored.length > 0) console.log(`not scored (infrastructure): ${out.unscored.join(", ")}`);
  if (out.aborted !== undefined) {
    console.error(`aborted: ${out.aborted} (the result file holds what finished)`);
    return 1;
  }
  if (out.stoppedBy === "spend_cap") {
    console.error("stopped by the spending guard; the result file says so");
    return 4;
  }
  return out.unscored.length > 0 ? 3 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`eval failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
