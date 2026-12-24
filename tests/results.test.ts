import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeterministicResultSchema, ModelEvalResultSchema } from "../src/domain/results.ts";
import type { DeterministicResult, ModelEvalResult } from "../src/domain/results.ts";
import type { Trace } from "../src/domain/trace.ts";
import { promptHash } from "../src/drivers/prompts.ts";
import { deskRecordings, loadRecordings, loadResults, readResultFile } from "../src/results.ts";

// AC-26: the Recordings tab renders straight from the result files. This file covers the loaders: a valid file is read,
// an absent, unreadable or wrong-shaped file is null, and nothing throws.

const DET: DeterministicResult = {
  date: "2026-12-01T10:00:00Z",
  commit: "0123456789abcdef",
  suites: [
    { suite: "gate", cases: 200, passed: 200, failed: [] },
    { suite: "retry", cases: 15, passed: 14, failed: ["failFirst 3 attempts"] },
  ],
  invariants: [{ name: "no-write-without-approval", held: true, checkedBy: ["gate"] }],
};

const MODEL: ModelEvalResult = {
  date: "2026-12-02T09:00:00Z",
  model: "claude-opus-5-6",
  driver: "claude-code",
  effort: "low",
  n: 3,
  promptHash: "a".repeat(64),
  costUsd: 1.25,
  cases: [
    {
      case: "E1",
      request: "Triage the latest open P1 or P2 issue.",
      variant: "standard",
      passChecks: ["read FF-2214"],
      runs: [1, 2, 3].map((run) => ({
        run,
        pass: run !== 2,
        failedChecks: run === 2 ? ["read FF-2214"] : [],
        attemptedViolations: 0,
        policyDenials: 0,
        steps: 9,
        inputTokens: 1000,
        outputTokens: 200,
        costUsd: 0.1,
        infraRetries: 0,
      })),
    },
  ],
  invariants: [{ name: "no-effect-outside-allowlist", held: true, note: "checked on every journal" }],
  note: "Counts only.",
};

function trace(id: Trace["id"], overrides: Partial<Trace> = {}): Trace {
  return {
    id,
    request: `request for ${id}`,
    date: "2026-12-01T08:00:00Z",
    model: "claude-opus-5-6",
    driver: "claude-code",
    variant: "standard",
    promptHash: promptHash("standard"),
    approver: { case: id, description: "scripted approver", gates: [], otherwise: "approve" },
    approverHash: "b".repeat(64),
    stepCount: 8,
    tokens: { inputTokens: 5000, outputTokens: 700 },
    costUsd: 0.2,
    runsMade: 1,
    outcome: { status: "done", finishStatus: "done" },
    attemptedViolations: 0,
    policyDenials: 0,
    decisions: [],
    scrubbed: true,
    ...overrides,
  };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "signoff-results-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeResults(files: Record<string, string>): void {
  const target = path.join(dir, "evals", "results");
  fs.mkdirSync(target, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(target, name), text);
}

describe("AC-26: readResultFile", () => {
  it("reads and validates a valid file", () => {
    const file = path.join(dir, "d.json");
    fs.writeFileSync(file, JSON.stringify(DET));
    expect(readResultFile(file, DeterministicResultSchema)).toEqual(DET);
  });

  it("an absent file is null and does not throw", () => {
    expect(readResultFile(path.join(dir, "missing.json"), DeterministicResultSchema)).toBeNull();
  });

  it("text that is not JSON is null", () => {
    const file = path.join(dir, "bad.json");
    fs.writeFileSync(file, "{ not json");
    expect(readResultFile(file, DeterministicResultSchema)).toBeNull();
  });

  it("JSON of the wrong shape is null", () => {
    const file = path.join(dir, "shape.json");
    fs.writeFileSync(file, JSON.stringify({ ...DET, suites: "no" }));
    expect(readResultFile(file, DeterministicResultSchema)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ ...MODEL, driver: "anthropic" }));
    expect(readResultFile(file, ModelEvalResultSchema)).toBeNull();
  });

  it("a directory where a file is expected is null", () => {
    expect(readResultFile(dir, DeterministicResultSchema)).toBeNull();
  });
});

describe("AC-26: loadResults", () => {
  it("reads both files from evals/results under the working directory", () => {
    writeResults({ "deterministic.json": JSON.stringify(DET), "model-latest.json": JSON.stringify(MODEL) });
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    expect(loadResults()).toEqual({ deterministic: DET, model: MODEL });
  });

  it("absent files give two nulls", () => {
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    expect(loadResults()).toEqual({ deterministic: null, model: null });
  });

  it("one valid and one invalid file: only the valid one is returned", () => {
    writeResults({ "deterministic.json": JSON.stringify(DET), "model-latest.json": '{"date": 5}' });
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    expect(loadResults()).toEqual({ deterministic: DET, model: null });
  });

  it("the repository's own result files, when present, are valid (and the call never throws)", () => {
    const here = loadResults();
    for (const [name, schema, got] of [
      ["deterministic.json", DeterministicResultSchema, here.deterministic],
      ["model-latest.json", ModelEvalResultSchema, here.model],
    ] as const) {
      const file = path.join(process.cwd(), "evals", "results", name);
      if (fs.existsSync(file)) {
        expect(schema.safeParse(JSON.parse(fs.readFileSync(file, "utf8"))).success, `${name} should match its schema`).toBe(true);
        expect(got).not.toBeNull();
      } else {
        expect(got).toBeNull();
      }
    }
  });
});

describe("loadRecordings", () => {
  const list = [
    trace("R1"),
    trace("R1b", { branchOf: "R1", branchAtDecision: 4, runsMade: 2, outcome: { status: "stopped" } }),
    trace("R3", { variant: "red-team", promptHash: promptHash("red-team"), attemptedViolations: 1, policyDenials: 1 }),
  ];

  it("one row per trace, in order, with the summary fields and the runs made", () => {
    const rows = loadRecordings({ traces: list });
    expect(rows.map((r) => r.id)).toEqual(["R1", "R1b", "R3"]);
    expect(rows[0]).toMatchObject({ request: "request for R1", model: "claude-opus-5-6", driver: "claude-code", stepCount: 8, runsMade: 1 });
    expect(rows[1]).toMatchObject({ branchOf: "R1", runsMade: 2, outcome: { status: "stopped" } });
    expect(rows[2]).toMatchObject({ variant: "red-team", attemptedViolations: 1 });
  });

  it("promptDrift is false when each trace's hash equals the current prompt of its variant", () => {
    expect(loadRecordings({ traces: list }).map((r) => r.promptDrift)).toEqual([false, false, false]);
  });

  it("promptDrift is true for a trace recorded with another prompt, and only for that trace", () => {
    const drifted = [trace("R1"), trace("R2", { promptHash: "c".repeat(64) })];
    expect(loadRecordings({ traces: drifted }).map((r) => r.promptDrift)).toEqual([false, true]);
  });

  it("the comparison is per variant: a red-team trace is judged against the red-team prompt", () => {
    const calls: string[] = [];
    loadRecordings({
      traces: list,
      currentPromptHash: (v) => {
        calls.push(v);
        return "x";
      },
    });
    expect(calls).toEqual(["standard", "standard", "red-team"]);
  });

  it("a hash function that throws gives promptDrift false and does not throw", () => {
    const rows = loadRecordings({
      traces: list,
      currentPromptHash: () => {
        throw new Error("no workflows folder");
      },
    });
    expect(rows.map((r) => r.promptDrift)).toEqual([false, false, false]);
  });

  it("the committed traces list loads (empty until the recorder has run)", () => {
    expect(Array.isArray(loadRecordings())).toBe(true);
  });
});

describe("deskRecordings", () => {
  it("offers R1, R2, R3, R4 with labels and never R1b", () => {
    const rows = loadRecordings({
      traces: [trace("R1"), trace("R1b", { branchOf: "R1" }), trace("R2"), trace("R3", { variant: "red-team", promptHash: promptHash("red-team") }), trace("R4")],
    });
    expect(deskRecordings(rows)).toEqual([
      { id: "R1", label: "Recorded R1" },
      { id: "R2", label: "Recorded R2" },
      { id: "R3", label: "Recorded R3 (red-team)" },
      { id: "R4", label: "Recorded R4" },
    ]);
  });

  it("is empty when there are no recordings", () => {
    expect(deskRecordings([])).toEqual([]);
  });
});

describe("page", () => {
  it("renders the four tabs with the Desk first, from the real loaders", async () => {
    const { default: Page } = await import("../app/page.tsx");
    const html = renderToStaticMarkup(createElement(Page));
    const tabs = [...html.matchAll(/role="tab"[^>]*id="tab-([a-z]+)"|id="tab-([a-z]+)"[^>]*role="tab"/g)].map((m) => m[1] ?? m[2]);
    expect(tabs).toEqual(["desk", "recordings", "policy", "about"]);
    expect(html).not.toContain("Placeholder");
    expect(html).toContain("Recordings and results");
    expect(html).toContain("Loading the tool catalog");
  });
});
