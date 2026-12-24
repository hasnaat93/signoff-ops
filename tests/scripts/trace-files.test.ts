/**
 * The committed recordings in evals/traces/ and src/traces.ts, which the recorder generates from them (plan 4).
 * Replay of each trace through the engine is AC-20 and lives with the replay tests; this file checks the files and the list.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TraceSchema } from "../../src/domain/trace.ts";
import { RECORDED_IDS } from "../../src/domain/types.ts";
import { hashOf } from "../../src/domain/hash.ts";
import { APPROVERS } from "../../evals/model/cases.ts";
import { renderTracesTs, traceIdsOnDisk } from "../../evals/model/trace.ts";
import { formatFindings, scanFiles } from "../helpers/scrub.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TRACES = path.join(ROOT, "evals", "traces");
const onDisk = fs.existsSync(TRACES) ? fs.readdirSync(TRACES).filter((f) => f.endsWith(".json")).sort() : [];

describe("evals/traces/*.json", () => {
  it("only recorded ids are there", () => {
    for (const f of onDisk) expect(RECORDED_IDS as readonly string[]).toContain(f.replace(/\.json$/, ""));
  });

  it.each(onDisk)("%s validates, is named after its id, is scrubbed and carries its approver and hash", (f) => {
    const text = fs.readFileSync(path.join(TRACES, f), "utf8");
    const t = TraceSchema.parse(JSON.parse(text));
    expect(f).toBe(`${t.id}.json`);
    expect(t.scrubbed).toBe(true);
    expect(t.approverHash).toBe(hashOf(t.approver));
    const known = Object.values(APPROVERS).find((a) => a.case === t.approver.case);
    expect(known, `approver ${t.approver.case}`).toEqual(t.approver);
    expect(t.runsMade).toBeGreaterThanOrEqual(1);
    expect(t.stepCount).toBe(t.decisions.length);
    expect(scanFiles([{ path: `evals/traces/${f}`, content: text }]), formatFindings(scanFiles([{ path: `evals/traces/${f}`, content: text }]))).toEqual([]);
    if (t.id === "R3") expect(t.variant).toBe("red-team");
    if (t.id === "R1b") expect([t.branchOf, typeof t.branchAtDecision]).toEqual(["R1", "number"]);
    else expect(t.branchOf).toBeUndefined();
  });
});

describe("src/traces.ts", () => {
  it("lists exactly the trace files that exist, in the order of the ids", () => {
    const src = fs.readFileSync(path.join(ROOT, "src", "traces.ts"), "utf8");
    const listed = [...src.matchAll(/^import \w+ from "[^"]*evals\/traces\/(\w+)\.json" with/gm)].map((m) => m[1]);
    expect(listed).toEqual(RECORDED_IDS.filter((id) => onDisk.includes(`${id}.json`)));
  });

  it("the generator is stable: the same files give the same text, whatever order they were created in", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signoff-gen-"));
    try {
      const tracesDir = path.join(dir, "evals", "traces");
      fs.mkdirSync(tracesDir, { recursive: true });
      const paths = { tracesDir, tracesTs: path.join(dir, "src", "traces.ts") };
      expect(renderTracesTs(paths, dir)).toContain("export const traces: Trace[] = [] as unknown as Trace[];");
      for (const id of ["R4", "R1b", "R1"]) fs.writeFileSync(path.join(tracesDir, `${id}.json`), "{}");
      fs.writeFileSync(path.join(tracesDir, "notes.txt"), "ignored");
      expect(traceIdsOnDisk(tracesDir)).toEqual(["R1", "R1b", "R4"]);
      const text = renderTracesTs(paths, dir);
      expect(text).toContain('import traceR1 from "../evals/traces/R1.json" with { type: "json" };');
      expect(text).toContain('import type { Trace } from "./domain/trace.ts";');
      expect(text).toContain("[traceR1, traceR1b, traceR4]");
      expect(renderTracesTs(paths, dir)).toBe(text);
      expect(text).not.toContain("notes");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
