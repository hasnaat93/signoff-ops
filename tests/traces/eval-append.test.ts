/**
 * `--append` of the model eval: a real eval is run one case per command, and the commands add to one dated result file.
 * Runs against the fake claude in a temporary workspace (never the real evals/ folder).
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelEvalResultSchema } from "../../src/domain/results.ts";
import { mergeResults, runEval, selectCases } from "../../evals/model/eval.ts";
import { injectionSteps, makeWorkspace, notFoundSteps, ownerSteps } from "../scripts/fake-run.ts";
import type { Workspace } from "../scripts/fake-run.ts";

let ws: Workspace;
beforeEach(() => {
  ws = makeWorkspace();
});
afterEach(() => ws.cleanup());

const pick = (...ids: string[]) => selectCases(ids.join(","));
const base = () => ({ resultsDir: ws.resultsDir, paths: ws.paths, date: "2026-03-12", commit: "abc123def456" });
const dated = () => path.join(ws.resultsDir, "model-2026-03-12.json");
const read = () => ModelEvalResultSchema.parse(JSON.parse(fs.readFileSync(dated(), "utf8")));

describe("runEval --append", () => {
  it("adds a later case to the same dated file, adds the costs and keeps the notes of both commands", async () => {
    ws.script([...ownerSteps(), ...ownerSteps()]);
    await runEval({ ...base(), cases: pick("E4"), n: 2, runner: ws.runner(), append: true });
    expect(read().cases.map((c) => c.case)).toEqual(["E4"]);
    ws.script([...notFoundSteps(), ...notFoundSteps()]);
    const out = await runEval({ ...base(), cases: pick("E5"), n: 2, runner: ws.runner(), append: true });
    const merged = read();
    expect(merged.cases.map((c) => [c.case, c.runs.length])).toEqual([
      ["E4", 2],
      ["E5", 2],
    ]);
    expect(merged.costUsd).toBeCloseTo(8 * 0.02, 6);
    expect(out.result.costUsd).toBeCloseTo(8 * 0.02, 6);
    expect(merged.note).toContain("Appended by a later command (E5)");
    expect(merged.note).toContain("Runs started: 4; runs scored: 4.");
    expect(merged.note).not.toContain("Runs started: 2");
    expect(merged.note.match(/counts, not rates/g)).toHaveLength(1);
    expect(merged.invariants[0]!.note).toContain("of the 4 scored run(s) in this file");
    expect(fs.readFileSync(path.join(ws.resultsDir, "model-latest.json"), "utf8")).toBe(fs.readFileSync(dated(), "utf8"));
  });

  it("keeps the case order of the eval even when a later case is run first", async () => {
    ws.script([...ownerSteps(), ...notFoundSteps()]);
    await runEval({ ...base(), cases: pick("E5"), n: 1, runner: ws.runner(), append: true });
    await runEval({ ...base(), cases: pick("E4"), n: 1, runner: ws.runner(), append: true });
    expect(read().cases.map((c) => c.case)).toEqual(["E4", "E5"]);
  });

  it("a third command does not repeat the invariant note text, and a command with nothing new to say still names itself", async () => {
    ws.script([...ownerSteps(), ...notFoundSteps(), ...injectionSteps()]);
    await runEval({ ...base(), cases: pick("E4"), n: 1, runner: ws.runner(), append: true });
    await runEval({ ...base(), cases: pick("E5"), n: 1, runner: ws.runner(), append: true });
    await runEval({ ...base(), cases: pick("E2"), n: 1, runner: ws.runner(), append: true });
    const merged = read();
    for (const inv of merged.invariants) expect(inv.note.match(/in this file/g)).toHaveLength(1);
    expect(merged.invariants[0]!.note).toContain("of the 3 scored run(s) in this file");
    expect(merged.note).toContain("Runs started: 3; runs scored: 3.");
    expect(merged.note).toMatch(/Appended by a later command \(E5\)\./);
  });

  it("refuses a case that is already in the file, and spends nothing doing so", async () => {
    ws.script([...ownerSteps(), ...ownerSteps()]);
    await runEval({ ...base(), cases: pick("E4"), n: 1, runner: ws.runner(), append: true });
    const before = fs.readFileSync(dated(), "utf8");
    const spentBefore = fs.readFileSync(ws.spendFile, "utf8");
    await expect(runEval({ ...base(), cases: pick("E4"), n: 1, runner: ws.runner(), append: true })).rejects.toThrow(/E4 already in the result file/);
    expect(fs.readFileSync(dated(), "utf8")).toBe(before);
    expect(fs.readFileSync(ws.spendFile, "utf8")).toBe(spentBefore);
  });

  it("refuses a different n before any paid step, and a plain run still refuses an existing file", async () => {
    ws.script([...ownerSteps(), ...notFoundSteps(), ...notFoundSteps()]);
    await runEval({ ...base(), cases: pick("E4"), n: 1, runner: ws.runner(), append: true });
    await expect(runEval({ ...base(), cases: pick("E5"), n: 2, runner: ws.runner(), append: true })).rejects.toThrow(/disagree on n/);
    expect(ws.calls()).toBe(2);
    await expect(runEval({ ...base(), cases: pick("E5"), n: 1, runner: ws.runner() })).rejects.toThrow(/--append/);
    await expect(runEval({ ...base(), cases: pick("E5"), n: 1, runner: ws.runner(), append: true, force: true })).rejects.toThrow(/cannot be combined/);
  });
});

describe("mergeResults", () => {
  const sample = (over: Record<string, unknown> = {}) =>
    ModelEvalResultSchema.parse({
      date: "2026-03-12",
      model: "claude-opus-5-6",
      driver: "claude-code",
      effort: "low",
      n: 3,
      promptHash: "a".repeat(64),
      commit: "abc",
      costUsd: 1,
      cases: [{ case: "E4", request: "r", variant: "standard", passChecks: ["x"], runs: [] }],
      invariants: [{ name: "no write without approval", held: true, note: "Checked over the journal of each of the 3 scored run(s); not a pass check." }],
      note: "first.",
      ...over,
    });

  it("an invariant that failed in either command is reported as not held", () => {
    const a = sample();
    const b = sample({
      cases: [{ case: "E5", request: "r", variant: "standard", passChecks: ["x"], runs: [] }],
      invariants: [{ name: "no write without approval", held: false, note: "n" }],
    });
    expect(mergeResults(a, b, []).invariants[0]!.held).toBe(false);
  });

  it("names both commits when the code changed between them, and refuses a different prompt hash", () => {
    const a = sample();
    const b = sample({ commit: "def", cases: [{ case: "E5", request: "r", variant: "standard", passChecks: ["x"], runs: [] }] });
    expect(mergeResults(a, b, []).note).toContain("ran at commit def; the first ran at abc");
    expect(() => mergeResults(a, { ...b, promptHash: "b".repeat(64) }, [])).toThrow(/prompt hash/);
  });
});
