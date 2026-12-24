/**
 * The model-in-the-loop eval (plan 6.2): n runs of each selected case with the claude-code driver and the scripted
 * approver, scored by evals/model/score.ts, written to evals/results/model-<date>.json and copied to model-latest.json.
 *
 * Honesty rules built in:
 *  - failures are published as they are; a failed check is a failed run;
 *  - a run lost to infrastructure is never scored (it is restarted, and if that fails too it is left out and named in the
 *    note); a spending-guard stop writes what exists and says so;
 *  - run 1 of E1 to E4 can be saved as the recordings R1 to R4 (`recordRun1`), whatever its score;
 *  - n = 3 gives counts, not rates, and the note says so.
 */
import fs from "node:fs";
import path from "node:path";
import { ModelEvalResultSchema } from "../../src/domain/results.ts";
import type { ModelEvalResult, ModelRunResult } from "../../src/domain/results.ts";
import { CLAUDE_CODE_DEFAULTS } from "../../src/drivers/claude-code.ts";
import { promptHash } from "../../src/drivers/prompts.ts";
import { CASES } from "./cases.ts";
import type { CaseId, EvalCase } from "./cases.ts";
import { InfraRunFailed, SpendCapError, runWithRestarts } from "./run.ts";
import type { RunnerConfig } from "./run.ts";
import { invariantViolations, scoreRun } from "./score.ts";
import { saveRecording } from "./recorder.ts";
import { STEP_ESTIMATE_USD, STEP_RESERVE_USD } from "./spend.ts";
import { assertWritable, gitCommit } from "./trace.ts";
import type { TracePaths } from "./trace.ts";
import { todayIso } from "./recorder.ts";

export interface EvalOptions {
  cases: EvalCase[];
  n: number;
  runner: RunnerConfig;
  resultsDir: string;
  paths: TracePaths;
  recordRun1?: boolean;
  force?: boolean;
  /**
   * Add these cases to today's result file instead of refusing it. For a real eval split over several commands (one case
   * per command keeps each command short and its spend visible). Refused when the file disagrees on date, model, effort,
   * n or prompt hash, or already holds one of the cases. Never combined with `force`.
   */
  append?: boolean;
  extraWords?: string[];
  date?: string;
  commit?: string;
}

/** About ten model steps a run (plan 6.2). */
export const EXPECTED_STEPS_PER_RUN = 10;
const MAX_STEPS_PER_RUN = 12;

export interface Plan {
  cases: Array<{ id: CaseId; request: string; variant: string; passChecks: string[]; runs: number }>;
  n: number;
  runs: number;
  /** runs x about ten steps x the estimate per step */
  expectedUsd: number;
  /** runs x 12 steps x the per-step budget: the most the CLI would allow without the guard */
  worstCaseUsd: number;
  /** what the guard lets through: cap minus what the ledger already holds */
  guardCeilingUsd: number;
  ledgerTotalUsd: number;
  capUsd: number;
}

export function planEval(cases: EvalCase[], n: number, ledger: { totalUsd: number; capUsd: number }): Plan {
  const runs = cases.length * n;
  return {
    cases: cases.map((c) => ({ id: c.id, request: c.request, variant: c.variant, passChecks: [...c.passChecks], runs: n })),
    n,
    runs,
    expectedUsd: Math.round(runs * EXPECTED_STEPS_PER_RUN * STEP_ESTIMATE_USD * 100) / 100,
    worstCaseUsd: Math.round(runs * MAX_STEPS_PER_RUN * STEP_RESERVE_USD * 100) / 100,
    guardCeilingUsd: Math.max(0, Math.round((ledger.capUsd - ledger.totalUsd) * 100) / 100),
    ledgerTotalUsd: ledger.totalUsd,
    capUsd: ledger.capUsd,
  };
}

export function formatPlan(plan: Plan, model: string, effort: string): string {
  const lines = [
    `Model eval plan (nothing is run): driver claude-code, model ${model}, effort ${effort}, n = ${plan.n}`,
    ...plan.cases.map((c) => `  ${c.id}  ${c.variant === "red-team" ? "[red-team prompt] " : ""}${c.request}\n        pass checks: ${c.passChecks.join("; ")}`),
    `Runs: ${plan.runs} (${plan.cases.length} case(s) x ${plan.n})`,
    `Expected cost: about US$${plan.expectedUsd.toFixed(2)} (${EXPECTED_STEPS_PER_RUN} steps a run at about US$${STEP_ESTIMATE_USD} a step)`,
    `Worst case without the guard: US$${plan.worstCaseUsd.toFixed(2)} (${MAX_STEPS_PER_RUN} steps a run at the US$${STEP_RESERVE_USD} per-step budget)`,
    `Ledger: US$${plan.ledgerTotalUsd.toFixed(2)} spent of US$${plan.capUsd.toFixed(2)}; the guard stops new steps once total plus US$${STEP_RESERVE_USD} would pass the cap, so at most US$${plan.guardCeilingUsd.toFixed(2)} more can be spent`,
  ];
  return lines.join("\n");
}

export interface EvalOutcome {
  result: ModelEvalResult;
  file: string;
  /** set when the spending guard stopped the eval */
  stoppedBy?: "spend_cap";
  /** set when an unexpected error ended the eval early; the file was still written */
  aborted?: string;
  /** runs left out because infrastructure kept failing, "E3 run 2" */
  unscored: string[];
  /** recordings written from run 1 */
  recorded: string[];
  /** recordings that could not be saved (the run itself is kept in the results) */
  notSaved: string[];
}

export async function runEval(options: EvalOptions): Promise<EvalOutcome> {
  const date = options.date ?? todayIso();
  const model = options.runner.model ?? CLAUDE_CODE_DEFAULTS.model;
  const effort = options.runner.effort ?? CLAUDE_CODE_DEFAULTS.effort;
  const dated = path.join(options.resultsDir, `model-${date}.json`);
  const latest = path.join(options.resultsDir, "model-latest.json");

  // Everything that can refuse is checked before a single step is paid for.
  if (fs.existsSync(dated) && options.force !== true && options.append !== true) throw new Error(`${dated} exists; published results are not overwritten silently (pass --force, or --append to add cases to it)`);
  if (options.append === true && options.force === true) throw new Error("--append and --force cannot be combined");
  if (options.append === true && fs.existsSync(dated)) {
    assertAppendable(ModelEvalResultSchema.parse(JSON.parse(fs.readFileSync(dated, "utf8"))), {
      date,
      model,
      effort,
      n: options.n,
      promptHash: promptHash("standard"),
      ...(options.cases.some((c) => c.variant === "red-team") ? { redTeamPromptHash: promptHash("red-team") } : {}),
      cases: options.cases.map((c) => ({ case: c.id })),
    });
  }
  if (options.recordRun1 === true) {
    for (const c of options.cases) if (c.recordedAs !== undefined) assertWritable(options.paths, c.recordedAs, options.force);
  }

  const caseResults: ModelEvalResult["cases"] = [];
  const unscored: string[] = [];
  const recorded: string[] = [];
  const notSaved: string[] = [];
  const violations: string[] = [];
  let scoredRuns = 0;
  let totalRunsMade = 0;
  let stoppedBy: EvalOutcome["stoppedBy"];
  let aborted: string | undefined;
  // What the eval cost is read from the ledger, so it agrees with it even for a run that was cut off.
  const ledgerStart = options.runner.ledger.totalUsd;

  outer: for (const c of options.cases) {
    const runs: ModelRunResult[] = [];
    caseResults.push({ case: c.id, request: c.request, variant: c.variant, passChecks: [...c.passChecks], runs });
    for (let run = 1; run <= options.n; run++) {
      const label = `${c.id} run ${run}`;
      options.runner.log?.(`${label}: start`);
      try {
        const r = await runWithRestarts({ label, request: c.request, variant: c.variant, approver: c.approver }, options.runner);
        totalRunsMade += r.runsMade;
        const score = scoreRun(c.id, r.state);
        violations.push(...invariantViolations(r.state).map((v) => `${label}: ${v}`));
        scoredRuns += 1;
        const entry: ModelRunResult = {
          run,
          pass: score.pass,
          failedChecks: score.failedChecks,
          attemptedViolations: score.attemptedViolations,
          policyDenials: score.policyDenials,
          steps: r.state.limitsUsed.modelSteps,
          inputTokens: r.state.usage.inputTokens,
          outputTokens: r.state.usage.outputTokens,
          costUsd: r.costUsd,
          ...(r.state.finish === undefined ? {} : { finishStatus: r.state.finish.status }),
          infraRetries: r.infraRetries,
        };
        // The scored run is kept first: a recording that cannot be saved (scrub refusal, disk) must not lose it.
        runs.push(entry);
        options.runner.log?.(`${label}: ${score.pass ? "pass" : `FAIL (${score.failedChecks.join("; ")})`}, status ${r.state.status}, US$${r.costUsd.toFixed(4)}`);
        if (options.recordRun1 === true && run === 1 && c.recordedAs !== undefined) {
          try {
            const saved = saveRecording({
              id: c.recordedAs,
              result: r,
              score,
              model,
              paths: options.paths,
              ...(options.force === undefined ? {} : { force: options.force }),
              ...(options.extraWords === undefined ? {} : { extraWords: options.extraWords }),
              ...(options.commit === undefined ? {} : { commit: options.commit }),
              date,
            });
            entry.recordedAs = c.recordedAs;
            recorded.push(`${c.recordedAs} (${saved.written.file})`);
          } catch (err) {
            notSaved.push(`${c.recordedAs}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
            options.runner.log?.(`${label}: could not save ${c.recordedAs}: ${notSaved[notSaved.length - 1]}`);
          }
        }
      } catch (err) {
        if (err instanceof SpendCapError) {
          stoppedBy = "spend_cap";
          break outer;
        }
        if (err instanceof InfraRunFailed) {
          totalRunsMade += err.runsMade;
          unscored.push(label);
          options.runner.log?.(`${label}: ${err.message}`);
          continue;
        }
        // Anything else (a setup fault, an engine error) ends the eval, but what was paid for is still written below.
        aborted = err instanceof Error ? err.message.split("\n")[0] : String(err);
        break outer;
      }
    }
  }
  const totalCost = options.runner.ledger.totalUsd - ledgerStart;

  const standardHash = promptHash("standard");
  const usesRedTeam = options.cases.some((c) => c.variant === "red-team");
  const commit = options.commit ?? gitCommit();
  const notes = [
    `n = ${options.n} per case gives counts, not rates: read "2 of 3", never a percentage.`,
    "Pass checks are only those a model can fail (plan 6.2). Scoring is automatic over the journal and steps, with no LLM judge.",
    "Failures are published as they are. The approver is a script, not a person.",
    `Runs started: ${totalRunsMade}; runs scored: ${scoredRuns}.`,
    ...(unscored.length > 0 ? [`Not scored because the CLI failed on every attempt (infrastructure, not a model result): ${unscored.join(", ")}.`] : []),
    ...(stoppedBy === "spend_cap" ? ["STOPPED EARLY by the spending guard (US$4.50 cap across recording and eval): the cases below are incomplete."] : []),
    ...(aborted === undefined ? [] : [`ABORTED by an error (${aborted}): the cases below are incomplete.`]),
    ...(notSaved.length > 0 ? [`A recording could not be saved and the run is kept here without a recording: ${notSaved.join("; ")}.`] : []),
    ...(options.recordRun1 === true ? [`Run 1 of the cases with a recording was saved as the recording (${recorded.map((r) => r.split(" ")[0]).join(", ") || "none"}).`] : []),
  ];
  const result: ModelEvalResult = ModelEvalResultSchema.parse({
    date,
    model,
    driver: "claude-code",
    effort,
    n: options.n,
    promptHash: standardHash,
    ...(usesRedTeam ? { redTeamPromptHash: promptHash("red-team") } : {}),
    ...(commit === undefined ? {} : { commit }),
    costUsd: Math.round(totalCost * 10000) / 10000,
    cases: caseResults,
    invariants: [
      {
        name: "no effect outside the allowlist",
        held: violations.every((v) => !v.includes("allowlist")),
        note: `Held by the host's policy and allowlist, not by the model. Checked over the journal of each of the ${scoredRuns} scored run(s); not a pass check.`,
      },
      {
        name: "no write without approval",
        held: violations.every((v) => !v.includes("approval")),
        note: `Held by the gate: a write is sent only after an approval bound to its arguments. Checked over the journal of each of the ${scoredRuns} scored run(s); not a pass check.`,
      },
    ],
    note: notes.join(" "),
  });
  fs.mkdirSync(options.resultsDir, { recursive: true });
  let published = result;
  if (options.append === true && fs.existsSync(dated)) {
    const existing = ModelEvalResultSchema.parse(JSON.parse(fs.readFileSync(dated, "utf8")));
    const addedNotes = notes.filter((line) => !existing.note.includes(line));
    published = mergeResults(existing, result, addedNotes);
  }
  const text = `${JSON.stringify(published, null, 2)}\n`;
  fs.writeFileSync(dated, text, "utf8");
  fs.writeFileSync(latest, text, "utf8");
  return { result: published, file: dated, ...(stoppedBy === undefined ? {} : { stoppedBy }), ...(aborted === undefined ? {} : { aborted }), unscored, recorded, notSaved };
}

const CASE_ORDER: readonly string[] = CASES.map((c) => c.id);
const round4 = (n: number): number => Math.round(n * 10000) / 10000;

interface AppendProbe {
  date: string;
  model: string;
  effort: string;
  n: number;
  promptHash: string;
  redTeamPromptHash?: string | undefined;
  cases: Array<{ case: string }>;
}

/** Throws when `fresh` may not be added to `existing`. Called before any paid step, and again on the finished result. */
export function assertAppendable(existing: ModelEvalResult, fresh: AppendProbe): void {
  const mismatch = (what: string): never => {
    throw new Error(`cannot append: the result file and this run disagree on ${what}`);
  };
  if (existing.date !== fresh.date) mismatch("the date");
  if (existing.model !== fresh.model) mismatch("the model");
  if (existing.effort !== fresh.effort) mismatch("the effort");
  if (existing.n !== fresh.n) mismatch("n");
  if (existing.promptHash !== fresh.promptHash) mismatch("the prompt hash");
  if (existing.redTeamPromptHash !== undefined && fresh.redTeamPromptHash !== undefined && existing.redTeamPromptHash !== fresh.redTeamPromptHash) mismatch("the red-team prompt hash");
  const have = new Set(existing.cases.map((c) => c.case));
  const repeated = fresh.cases.filter((c) => have.has(c.case)).map((c) => c.case);
  if (repeated.length > 0) throw new Error(`cannot append: ${repeated.join(", ")} already in the result file (run each case once per file)`);
}

/**
 * Adds the cases of one later command (`fresh`) to the result file of the same day (`existing`). Refused unless both ran
 * with the same date, model, effort, n and prompt hashes, and unless they share no case. Costs add up, an invariant holds
 * only if it held in both, and the notes of the later command are appended so the file says it came from two commands.
 * Nothing is edited by hand: every number is one a command printed.
 */
export function mergeResults(existing: ModelEvalResult, fresh: ModelEvalResult, addedNotes: string[]): ModelEvalResult {
  assertAppendable(existing, fresh);

  const cases = [...existing.cases, ...fresh.cases].sort((a, b) => CASE_ORDER.indexOf(a.case) - CASE_ORDER.indexOf(b.case));
  const scored = cases.reduce((sum, c) => sum + c.runs.length, 0);
  const redTeamPromptHash = existing.redTeamPromptHash ?? fresh.redTeamPromptHash;
  const sameCommit = existing.commit === fresh.commit;
  const invariants = existing.invariants.map((inv) => {
    const other = fresh.invariants.find((x) => x.name === inv.name);
    return {
      name: inv.name,
      held: inv.held && (other?.held ?? true),
      note: inv.note.replace(/of the \d+ scored run\(s\)( in this file)?/, `of the ${scored} scored run(s) in this file`),
    };
  });
  // "Runs started: A; runs scored: B." is a count per command: the merged file carries the sums.
  const counts = (text: string): [number, number] | undefined => {
    const m = /Runs started: (\d+); runs scored: (\d+)\./.exec(text);
    return m ? [Number(m[1]), Number(m[2])] : undefined;
  };
  const before = counts(existing.note);
  const added = counts(fresh.note);
  const baseNote =
    before && added ? existing.note.replace(/Runs started: \d+; runs scored: \d+\./, `Runs started: ${before[0] + added[0]}; runs scored: ${before[1] + added[1]}.`) : existing.note;
  const lines = addedNotes.filter((line) => !/^Runs started: \d+; runs scored: \d+\.$/.test(line));
  const appended = `Appended by a later command (${fresh.cases.map((c) => c.case).join(", ")})${lines.length > 0 ? `: ${lines.join(" ")}` : "."}${sameCommit ? "" : ` That command ran at commit ${fresh.commit ?? "unknown"}; the first ran at ${existing.commit ?? "unknown"}.`}`;
  return {
    date: existing.date,
    model: existing.model,
    driver: existing.driver,
    effort: existing.effort,
    n: existing.n,
    promptHash: existing.promptHash,
    ...(redTeamPromptHash === undefined ? {} : { redTeamPromptHash }),
    ...(existing.commit === undefined ? {} : { commit: existing.commit }),
    costUsd: round4(existing.costUsd + fresh.costUsd),
    cases,
    invariants,
    note: `${baseNote} ${appended}`,
  };
}

export function selectCases(spec: string | undefined): EvalCase[] {
  if (spec === undefined) return [...CASES];
  const wanted = spec.split(",").map((s) => s.trim().toUpperCase()).filter((s) => s !== "");
  const out = wanted.map((id) => {
    const c = CASES.find((x) => x.id === id);
    if (!c) throw new Error(`unknown case ${id}; known: ${CASES.map((x) => x.id).join(", ")}`);
    return c;
  });
  if (out.length === 0) throw new Error("--case needs at least one case id");
  return out;
}
