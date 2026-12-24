/**
 * Records ONE agent run (plan 4): node scripts/record.ts <R1|R1b|R2|R3|R4> [--force] [--prior-runs N]
 *
 * Runs this repo's own engine with the claude-code driver and the scripted approver of the case, then writes
 * evals/traces/<id>.json (after the scrub pass) and regenerates src/traces.ts. It spends real money, within the ledger in
 * evals/results/spend.json (hard cap US$4.50 with the model eval). It never edits an existing trace: an existing file is
 * refused unless --force is given, and then the run counts add up and are printed.
 * R1b needs evals/traces/R1.json (see evals/model/recorder.ts for why).
 */
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { COMMON_OPTIONS, commonFlags, runnerConfig } from "../evals/model/cli.ts";
import { RECORDINGS } from "../evals/model/cases.ts";
import { RecorderError, recordOne } from "../evals/model/recorder.ts";
import { InfraRunFailed, RunnerFault, SpendCapError } from "../evals/model/run.ts";
import { ScrubRefusal, TraceExistsError } from "../evals/model/trace.ts";
import { RECORDED_IDS } from "../src/domain/types.ts";
import type { RecordedId } from "../src/domain/types.ts";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { ...COMMON_OPTIONS, "prior-runs": { type: "string" } },
  });
  const id = positionals[0];
  if (positionals.length !== 1 || !RECORDINGS.some((r) => r.id === id)) {
    console.error(`usage: node scripts/record.ts <${RECORDED_IDS.join("|")}> [--force] [--prior-runs N] [--model M] [--effort E]`);
    return 2;
  }
  const prior = values["prior-runs"] === undefined ? 0 : Number(values["prior-runs"]);
  if (!Number.isInteger(prior) || prior < 0) {
    console.error("--prior-runs must be a whole number of earlier runs that left no trace");
    return 2;
  }
  const flags = commonFlags(values);
  const runner = runnerConfig(flags, (line) => console.error(line));
  console.error(`recording ${id}; ledger US$${runner.ledger.totalUsd.toFixed(4)} of US$${runner.ledger.capUsd.toFixed(2)}`);
  const out = await recordOne({
    id: id as RecordedId,
    runner,
    paths: flags.paths,
    force: flags.force,
    priorRuns: prior,
  });
  const t = out.trace;
  console.log(
    [
      `${t.id} written to ${out.written.file}${out.written.replaced ? " (replaced an existing trace)" : ""}`,
      `  status ${t.outcome.status}${t.outcome.finishStatus ? `, finish ${t.outcome.finishStatus}` : ""}; ${t.stepCount} steps; tokens ${t.tokens.inputTokens} in, ${t.tokens.outputTokens} out; cost US$${t.costUsd}`,
      `  runs made: ${t.runsMade}${out.written.previousRunsMade === undefined ? "" : ` (the replaced trace had ${out.written.previousRunsMade})`}; infrastructure retries: ${out.result.infraRetries}`,
      `  attempted violations ${t.attemptedViolations}; policy denials ${t.policyDenials}`,
      ...(out.score ? [`  eval checks on this run: ${out.score.pass ? "all pass" : `FAILED: ${out.score.failedChecks.join("; ")}`} (the trace is kept either way)`] : []),
      `  ledger now US$${runner.ledger.totalUsd.toFixed(4)} of US$${runner.ledger.capUsd.toFixed(2)}`,
    ].join("\n"),
  );
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof SpendCapError) console.error(`stopped: ${message}`);
    else if (err instanceof InfraRunFailed) console.error(`not recorded: ${message}. Retry with --prior-runs ${err.runsMade} so the run count stays true.`);
    else if (err instanceof TraceExistsError || err instanceof ScrubRefusal || err instanceof RecorderError || err instanceof RunnerFault) console.error(message);
    else console.error(`record failed: ${message}`);
    process.exitCode = err instanceof SpendCapError ? 4 : err instanceof InfraRunFailed ? 3 : 1;
  },
);
