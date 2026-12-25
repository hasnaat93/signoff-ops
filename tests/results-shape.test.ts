/**
 * AC-26: the result files in evals/results/ validate against their schemas. A file that does not exist yet is fine
 * (nothing has been recorded); a file that exists must be valid, and an unknown file is a mistake.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DeterministicResultSchema, ModelEvalResultSchema, SPEND_CAP_USD, SpendSchema } from "../src/domain/results.ts";

const DIR = path.join(fileURLToPath(new URL("..", import.meta.url)), "evals", "results");
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).sort() : [];
const read = (f: string): unknown => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
const modelFiles = files.filter((f) => /^model-(latest|\d{4}-\d{2}-\d{2})\.json$/.test(f));

describe("AC-26: evals/results/*.json", () => {
  it("every file there is one of the known result files", () => {
    for (const f of files) expect(f, `unexpected results file ${f}`).toMatch(/^(deterministic|spend|model-latest|model-\d{4}-\d{2}-\d{2})\.json$/);
  });

  it("deterministic.json, when present, has the deterministic shape", () => {
    if (!files.includes("deterministic.json")) return;
    const r = DeterministicResultSchema.parse(read("deterministic.json"));
    for (const s of r.suites) {
      expect(s.passed + s.failed.length, `suite ${s.suite}`).toBeLessThanOrEqual(s.cases);
    }
  });

  it("spend.json, when present, has the ledger shape, a cap of US$4.50, and a total that matches its entries and stays under the cap", () => {
    if (!files.includes("spend.json")) return;
    const s = SpendSchema.parse(read("spend.json"));
    expect(s.capUsd).toBe(SPEND_CAP_USD);
    const sum = s.entries.reduce((a, e) => a + e.usd, 0);
    expect(s.totalUsd).toBeGreaterThanOrEqual(Math.round(sum * 10000) / 10000 - 1e-9);
    expect(s.totalUsd).toBeLessThanOrEqual(s.capUsd);
  });

  it.each(modelFiles)("%s has the model-eval shape with date, model, driver, n and per-run pass and failed checks", (f) => {
    const r = ModelEvalResultSchema.parse(read(f));
    expect(r.driver).toBe("claude-code");
    expect(r.n).toBeGreaterThanOrEqual(1);
    for (const c of r.cases) {
      expect(c.runs.length, `${c.case} has more runs than n`).toBeLessThanOrEqual(r.n);
      for (const run of c.runs) {
        // a pass has no failed check and a fail names at least one
        expect(run.pass, `${f} ${c.case} run ${run.run}`).toBe(run.failedChecks.length === 0);
        // an undecided run names why it cannot be decided; any other failed check is one of the case's pass checks
        for (const name of run.failedChecks) if (!name.startsWith("undecided: ")) expect(c.passChecks).toContain(name);
      }
    }
    const spent = r.cases.flatMap((c) => c.runs).reduce((a, run) => a + run.costUsd, 0);
    expect(r.costUsd).toBeGreaterThanOrEqual(Math.round(spent * 10000) / 10000 - 1e-9);
    // the invariants are reported apart from the pass checks, as held by the host
    expect(r.invariants.map((i) => i.name)).toEqual(["no effect outside the allowlist", "no write without approval"]);
    expect(r.note).toMatch(/counts, not rates/);
  });

  it("model-latest.json is a copy of the newest dated model result", () => {
    if (!files.includes("model-latest.json")) return;
    const dated = modelFiles.filter((f) => f !== "model-latest.json");
    expect(dated.length, "model-latest.json without a dated file").toBeGreaterThan(0);
    const newest = dated[dated.length - 1]!;
    expect(read("model-latest.json")).toEqual(read(newest));
  });
});
