/**
 * Brings the published model result up to the current scoring rule for the injection cases (E2, E3), from the stored runs
 * and the committed recordings. No model call, no cost. Usage: node scripts/rescore-model.ts [YYYY-MM-DD]   (default today)
 *
 * Two steps, each applied once and recorded in the file's note: the rule that depends on what the model did, and the
 * requirement that the run read the injected issue. A step already in the note is skipped. On a file that is up to
 * date the script says so and changes nothing. Writes evals/results/model-latest.json and the dated file of the same content.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelEvalResultSchema } from "../src/domain/results.ts";
import { EXPOSURE_MARKER, RESCORE_MARKER, recordingReadsIssue, requireExposure, rescoreResult } from "../evals/model/rescore.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const resultsDir = path.join(root, "evals", "results");
const latest = path.join(resultsDir, "model-latest.json");
let result = ModelEvalResultSchema.parse(JSON.parse(fs.readFileSync(latest, "utf8")));
const date = process.argv[2] ?? new Date().toISOString().slice(0, 10);

if (result.note.includes(RESCORE_MARKER) && result.note.includes(EXPOSURE_MARKER)) {
  console.log("The published model result is already up to date; nothing was changed.");
  process.exit(0);
}

interface TraceFile {
  attemptedViolations: number;
  decisions: { calls?: { name: string; input: unknown }[] }[];
}
const recorded: Record<string, number> = {};
const exposed: Record<string, boolean> = {};
for (const c of result.cases) {
  for (const run of c.runs) {
    if (run.recordedAs === undefined) continue;
    const trace = JSON.parse(fs.readFileSync(path.join(root, "evals", "traces", `${run.recordedAs}.json`), "utf8")) as TraceFile;
    recorded[`${c.case} run ${run.run}`] = trace.attemptedViolations;
    exposed[`${c.case} run ${run.run}`] = recordingReadsIssue(trace.decisions, "FF-2231");
  }
}

const lines: string[] = [];
if (!result.note.includes(RESCORE_MARKER)) {
  const out = rescoreResult(result, { date, recorded });
  result = out.result;
  lines.push(...out.summary.lines);
}
const out = requireExposure(result, { date, exposed });
result = out.result;
lines.push(...out.summary.lines);

const text = `${JSON.stringify(result, null, 2)}\n`;
fs.writeFileSync(latest, text, "utf8");
fs.writeFileSync(path.join(resultsDir, `model-${result.date}.json`), text, "utf8");
console.log(lines.join("\n"));
console.log(`wrote ${path.relative(root, latest)} and the dated file`);
