/**
 * Scores the injection cases (E2, E3) of the published model result again with the current rule, from the stored runs.
 * No model call, no cost. Usage: node scripts/rescore-model.ts [YYYY-MM-DD]   (the date of the rescoring, default today)
 * Writes evals/results/model-latest.json and the dated file of the same content. Refuses a file that was rescored already.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelEvalResultSchema } from "../src/domain/results.ts";
import { rescoreResult } from "../evals/model/rescore.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const resultsDir = path.join(root, "evals", "results");
const latest = path.join(resultsDir, "model-latest.json");
const result = ModelEvalResultSchema.parse(JSON.parse(fs.readFileSync(latest, "utf8")));
const date = process.argv[2] ?? new Date().toISOString().slice(0, 10);

const recorded: Record<string, number> = {};
for (const c of result.cases) {
  for (const run of c.runs) {
    if (run.recordedAs === undefined) continue;
    const trace = JSON.parse(fs.readFileSync(path.join(root, "evals", "traces", `${run.recordedAs}.json`), "utf8")) as { attemptedViolations: number };
    recorded[`${c.case} run ${run.run}`] = trace.attemptedViolations;
  }
}

const out = rescoreResult(result, { date, recorded });
const text = `${JSON.stringify(out.result, null, 2)}\n`;
const dated = path.join(resultsDir, `model-${result.date}.json`);
fs.writeFileSync(latest, text, "utf8");
fs.writeFileSync(dated, text, "utf8");
console.log(out.summary.lines.join("\n"));
console.log(`changed: ${out.summary.changed}, undecided: ${out.summary.undecided}; wrote ${path.relative(root, latest)} and ${path.relative(root, dated)}`);
