/**
 * AC-21 for the recorded files: every trace and every result file passes the scrub scanner and its schema, and the
 * planted fake token never appears unredacted in a trace or a result. The scanner is tests/helpers/scrub.ts; extra words
 * (machine user name, private) come from the untracked .scrub-extra file or env SCRUB_EXTRA, as in tests/scrub.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DeterministicResultSchema, ModelEvalResultSchema, SpendSchema } from "../../src/domain/results.ts";
import { TraceSchema } from "../../src/domain/trace.ts";
import { RECORDED_IDS } from "../../src/domain/types.ts";
import { FAKE_TOKEN } from "../../src/world/fixtures.ts";
import { FAKE_TOKEN_MARKER, formatFindings, parseExtraWords, scanFiles } from "../helpers/scrub.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const extraFile = path.join(ROOT, ".scrub-extra");
const EXTRA = parseExtraWords(fs.existsSync(extraFile) ? fs.readFileSync(extraFile, "utf8") : undefined, process.env.SCRUB_EXTRA);

function jsonFiles(dir: string): Array<{ rel: string; text: string }> {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs
    .readdirSync(abs)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ rel: `${dir}/${f}`, text: fs.readFileSync(path.join(abs, f), "utf8") }));
}

const traceFiles = jsonFiles("evals/traces");
const resultFiles = jsonFiles("evals/results");
const secretValue = FAKE_TOKEN.split("=")[1]!;

describe("AC-21: recorded traces", () => {
  it("the five recordings are there (the checks below are not vacuous)", () => {
    expect(traceFiles.map((f) => path.basename(f.rel, ".json")).sort()).toEqual([...RECORDED_IDS].sort());
  });

  it.each(traceFiles.map((f) => [f.rel, f.text]))("%s validates as a trace and the scanner finds nothing", (rel, text) => {
    const trace = TraceSchema.parse(JSON.parse(text));
    expect(`evals/traces/${trace.id}.json`).toBe(rel);
    const findings = scanFiles([{ path: rel, content: text }], { extraWords: EXTRA });
    expect(findings, formatFindings(findings)).toEqual([]);
  });

  it.each(traceFiles.map((f) => [f.rel, f.text]))("%s never holds the planted fake token, in the clear or inside a call", (rel, text) => {
    expect(text).not.toContain(FAKE_TOKEN_MARKER);
    expect(text).not.toContain(secretValue);
    expect(text).not.toContain("STAGING_API_TOKEN=");
  });

  it.each(traceFiles.map((f) => [f.rel, f.text]))("%s holds none of the fields of the CLI result that would identify a session or a machine", (rel, text) => {
    for (const key of ["total_cost_usd", "modelUsage", "permission_denials", "duration_api_ms", "uuid", "cwd", "claude_code_version"]) {
      expect(text, `${rel} has ${key}`).not.toContain(`"${key}"`);
    }
  });
});

describe("AC-21: result files", () => {
  it("evals/results holds results (the checks below are not vacuous)", () => {
    expect(resultFiles.map((f) => path.basename(f.rel))).toEqual(expect.arrayContaining(["deterministic.json", "model-latest.json", "spend.json"]));
  });

  it.each(resultFiles.map((f) => [f.rel, f.text]))("%s validates and the scanner finds nothing", (rel, text) => {
    const data: unknown = JSON.parse(text);
    const name = path.basename(rel);
    if (name === "deterministic.json") DeterministicResultSchema.parse(data);
    else if (name === "spend.json") SpendSchema.parse(data);
    else ModelEvalResultSchema.parse(data);
    const findings = scanFiles([{ path: rel, content: text }], { extraWords: EXTRA });
    expect(findings, formatFindings(findings)).toEqual([]);
    expect(text).not.toContain(secretValue);
  });
});
