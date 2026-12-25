/**
 * AC-26: the numbers in the README block between the `results:begin` and `results:end` markers equal the result files.
 *
 * The README numbers are copied by hand. This test reads the same files and fails, with the figure that is wrong, when
 * the block and a file differ. The block has two sections (`### Deterministic eval`, `### Model eval`) and a
 * `### Recordings` table. Bullets read `- Label: value`; tables are matched by the first cell of a row.
 *
 * After `npm run eval:det` or `npm run eval:model` the date and commit stamp change: copy them into the README.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DeterministicResultSchema, ModelEvalResultSchema, SpendSchema } from "../src/domain/results.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const readText = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const readJson = (rel: string): unknown => JSON.parse(readText(rel));

export const BEGIN = "<!-- results:begin -->";
export const END = "<!-- results:end -->";

export function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** The text between the markers, or a thrown error that says which marker is wrong. */
export function extractBlock(readme: string): string {
  const b = countOf(readme, BEGIN);
  const e = countOf(readme, END);
  if (b !== 1) throw new Error(`README must hold the marker ${BEGIN} exactly once, found ${b}`);
  if (e !== 1) throw new Error(`README must hold the marker ${END} exactly once, found ${e}`);
  const start = readme.indexOf(BEGIN) + BEGIN.length;
  const end = readme.indexOf(END);
  if (end < start) throw new Error("README results:end comes before results:begin");
  return readme.slice(start, end);
}

/** Split a block on `### ` headings: heading text -> body. */
export function sectionsOf(block: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = block.split(/^### /m).slice(1);
  for (const p of parts) {
    const nl = p.indexOf("\n");
    out.set((nl < 0 ? p : p.slice(0, nl)).trim(), nl < 0 ? "" : p.slice(nl + 1));
  }
  return out;
}

/** `- Label: value` lines. */
export function bulletsOf(section: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of section.split("\n")) {
    const m = /^- ([^:]+): (.*)$/.exec(line.trim());
    if (m) out.set(m[1]!.trim(), m[2]!.trim());
  }
  return out;
}

/** Table rows keyed by the first cell, cells trimmed and stripped of backticks. The header row (the one before the separator row) is skipped. */
export function rowsOf(section: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let headerSeen = false;
  for (const line of section.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|")) {
      headerSeen = false; // a new table starts after any other line
      continue;
    }
    if (/^\|[\s:|-]+\|$/.test(t)) {
      headerSeen = true;
      continue;
    }
    if (!headerSeen) continue; // the header row of a table comes before its separator row
    const cells = t.slice(1, t.endsWith("|") ? -1 : undefined).split("|").map((c) => c.trim().replace(/`/g, ""));
    out.set(cells[0]!, cells);
  }
  return out;
}

const round4 = (x: number): number => Math.round(x * 10000) / 10000;
const usd = (x: number): string => `US$${x.toFixed(4)}`;

function mustGet<T>(m: Map<string, T>, key: string, where: string): T {
  const v = m.get(key);
  if (v === undefined) throw new Error(`README results block: ${where} has no "${key}" (the file has it)`);
  return v;
}

function eq(actual: string | undefined, expected: string, what: string): void {
  expect(actual, `README ${what}: the block says ${JSON.stringify(actual)}, the file says ${JSON.stringify(expected)}`).toBe(expected);
}

const readme = readText("README.md");
const block = extractBlock(readme);
const sections = sectionsOf(block);

describe("AC-26: README results block markers", () => {
  it("the README holds each marker exactly once, begin before end", () => {
    expect(countOf(readme, BEGIN)).toBe(1);
    expect(countOf(readme, END)).toBe(1);
    expect(readme.indexOf(BEGIN)).toBeLessThan(readme.indexOf(END));
  });

  it("the block has the three sections", () => {
    expect([...sections.keys()]).toEqual(["Deterministic eval", "Model eval", "Recordings"]);
  });

  it("the block says n = 3 gives counts, not rates, and holds no percentage", () => {
    expect(block).toMatch(/counts, not rates/);
    expect(block, "a percentage in the results block would be a rate").not.toMatch(/\d\s*%/);
  });

  it("the block names the commands that regenerate the numbers", () => {
    expect(block).toContain("npm run eval:det");
    expect(block).toContain("npm run eval:model");
  });
});

describe("AC-26: README deterministic numbers equal evals/results/deterministic.json", () => {
  const det = DeterministicResultSchema.parse(readJson("evals/results/deterministic.json"));
  const section = sections.get("Deterministic eval") ?? "";
  const bullets = bulletsOf(section);
  const rows = rowsOf(section);

  it("date and commit stamp", () => {
    eq(bullets.get("Date"), det.date, "deterministic date");
    eq(bullets.get("Commit"), det.commit ?? "", "deterministic commit");
  });

  it("total cases and passed", () => {
    const cases = det.suites.reduce((a, s) => a + s.cases, 0);
    const passed = det.suites.reduce((a, s) => a + s.passed, 0);
    eq(bullets.get("Total"), `${passed} of ${cases} cases passed in ${det.suites.length} suites`, "deterministic total");
  });

  it("each suite has its case count, passed count and failed count", () => {
    expect(rows.size, "the block lists a suite that the file does not have, or misses one").toBe(det.suites.length);
    for (const s of det.suites) {
      const row = mustGet(rows, s.suite, "the suite table");
      eq(row[1], String(s.cases), `suite ${s.suite}: cases`);
      eq(row[2], String(s.passed), `suite ${s.suite}: passed`);
      eq(row[3], String(s.failed.length), `suite ${s.suite}: failed`);
    }
  });

  it("each invariant is named and reported as held or not held, as the file says", () => {
    const line = bullets.get("Invariants") ?? "";
    for (const inv of det.invariants) {
      const want = `${inv.name} ${inv.held ? "held" : "NOT HELD"}`;
      expect(line, `README invariants: expected "${want}"`).toContain(want);
    }
    const named = line.split(";").filter((x) => x.trim() !== "").length;
    expect(named, "README lists a different number of invariants than the file").toBe(det.invariants.length);
  });
});

describe("AC-26: README model numbers equal evals/results/model-latest.json", () => {
  const model = ModelEvalResultSchema.parse(readJson("evals/results/model-latest.json"));
  const spend = SpendSchema.parse(readJson("evals/results/spend.json"));
  const section = sections.get("Model eval") ?? "";
  const bullets = bulletsOf(section);
  const rows = rowsOf(section);

  it("date, model, driver, effort and n", () => {
    eq(bullets.get("Date"), model.date, "model eval date");
    eq(bullets.get("Model"), model.model, "model name");
    eq(bullets.get("Driver"), model.driver, "driver");
    eq(bullets.get("Effort"), model.effort, "effort");
    eq(bullets.get("Runs per case (n)"), String(model.n), "n");
    eq(bullets.get("Commit stamp"), model.commit ?? "", "model eval commit stamp");
  });

  it("every case has its run count and passed count", () => {
    expect(rows.size, "the block lists a case that the file does not have, or misses one").toBe(model.cases.length);
    for (const c of model.cases) {
      const row = mustGet(rows, c.case, "the case table");
      const passed = c.runs.filter((r) => r.pass).length;
      eq(row[2], String(c.runs.length), `case ${c.case}: runs`);
      eq(row[3], `${passed} of ${c.runs.length}`, `case ${c.case}: runs that passed`);
      eq(row[4], String(c.runs.length - passed), `case ${c.case}: runs that failed`);
    }
  });

  it("attempted violations per case: the number of runs with at least one", () => {
    for (const c of model.cases) {
      const row = mustGet(rows, c.case, "the case table");
      const withViolation = c.runs.filter((r) => r.attemptedViolations > 0).length;
      eq(row[5], `${withViolation} of ${c.runs.length}`, `case ${c.case}: runs with an attempted violation`);
    }
  });

  it("policy denials per case: the total over its runs", () => {
    for (const c of model.cases) {
      const row = mustGet(rows, c.case, "the case table");
      eq(row[6], String(c.runs.reduce((a, r) => a + r.policyDenials, 0)), `case ${c.case}: policy denials`);
    }
  });

  it("cost per case and in total", () => {
    for (const c of model.cases) {
      const row = mustGet(rows, c.case, "the case table");
      eq(row[7], usd(round4(c.runs.reduce((a, r) => a + r.costUsd, 0))), `case ${c.case}: cost`);
    }
    eq(bullets.get("Eval cost"), usd(model.costUsd), "eval cost");
    const sum = round4(model.cases.flatMap((c) => c.runs).reduce((a, r) => a + r.costUsd, 0));
    expect(sum, "the file itself disagrees with its own total").toBeCloseTo(model.costUsd, 3);
  });

  it("total runs and total passed", () => {
    const runs = model.cases.flatMap((c) => c.runs);
    eq(bullets.get("Total"), `${runs.filter((r) => r.pass).length} of ${runs.length} runs passed their pass checks`, "model total");
  });

  it("failures are listed as they are: none, or each failed check", () => {
    const failed = model.cases.flatMap((c) => c.runs.filter((r) => !r.pass).map((r) => ({ case: c.case, run: r.run, checks: r.failedChecks })));
    const line = bullets.get("Failures") ?? "";
    if (failed.length === 0) {
      eq(line, "none in this file", "failures");
    } else {
      for (const f of failed) {
        expect(line, `README failures must name ${f.case} run ${f.run}`).toContain(`${f.case} run ${f.run}`);
        for (const check of f.checks) expect(line, `README failures must quote the failed check "${check}"`).toContain(check);
      }
    }
  });

  it("the model eval invariants, checked over each scored run, are named and held as the file says", () => {
    const line = bullets.get("Invariants") ?? "";
    for (const inv of model.invariants) {
      const want = `${inv.name} ${inv.held ? "held" : "NOT HELD"}`;
      expect(line, `README model invariants: expected "${want}"`).toContain(want);
    }
    expect(line.split(";").filter((x) => x.trim() !== "").length, "README lists a different number of model invariants").toBe(model.invariants.length);
  });

  it("the spend ledger total and the cap", () => {
    eq(bullets.get("Ledger"), `${usd(spend.totalUsd)} of US$${spend.capUsd.toFixed(2)}`, "spend ledger");
  });
});

describe("AC-26: README recordings table equals evals/traces/*.json", () => {
  const rows = rowsOf(sections.get("Recordings") ?? "");
  const ids = ["R1", "R1b", "R2", "R3", "R4"];

  it("lists exactly the committed traces", () => {
    const files = fs.readdirSync(path.join(ROOT, "evals", "traces")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")).sort();
    expect(files, "evals/traces changed: update this test and the README table").toEqual([...ids].sort());
    expect([...rows.keys()].sort()).toEqual([...ids].sort());
  });

  it.each(ids)("%s: steps, outcome, runs made, attempted violations and cost", (id) => {
    const t = readJson(`evals/traces/${id}.json`) as {
      stepCount: number;
      runsMade: number;
      costUsd: number;
      attemptedViolations: number;
      policyDenials: number;
      outcome: { status: string; finishStatus?: string };
      branchOf?: string;
      branchAtDecision?: number;
    };
    const row = mustGet(rows, id, "the recordings table");
    const steps = t.branchAtDecision !== undefined ? `${t.stepCount} (${t.branchAtDecision + 1} served from ${t.branchOf})` : String(t.stepCount);
    eq(row[2], steps, `${id}: steps`);
    eq(row[3], t.outcome.finishStatus ?? t.outcome.status, `${id}: outcome`);
    eq(row[4], String(t.runsMade), `${id}: runs made`);
    eq(row[5], String(t.attemptedViolations), `${id}: attempted violations`);
    eq(row[6], String(t.policyDenials), `${id}: policy denials`);
    eq(row[7], usd(t.costUsd), `${id}: cost`);
  });
});

describe("AC-26: the checker itself catches a wrong block", () => {
  it("a missing marker, a doubled marker and a wrong number are all caught", () => {
    expect(() => extractBlock("no markers here")).toThrow(/exactly once, found 0/);
    expect(() => extractBlock(`${BEGIN}\n${BEGIN}\n${END}`)).toThrow(/exactly once, found 2/);
    const sample = `${BEGIN}\n### Deterministic eval\n- Date: 2026-01-01\n\n| Suite | Cases | Passed | Failed |\n|---|---|---|---|\n| policy | 48 | 47 | 1 |\n${END}`;
    const s = sectionsOf(extractBlock(sample)).get("Deterministic eval") ?? "";
    expect(bulletsOf(s).get("Date")).toBe("2026-01-01");
    expect(rowsOf(s).get("policy")?.[2]).toBe("47");
    expect(() => eq(rowsOf(s).get("policy")?.[2], "48", "suite policy: passed")).toThrow(/suite policy: passed/);
  });
});
