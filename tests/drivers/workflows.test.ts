/** AC-25 (workflow part): the workflow template folder is valid, names only real, allowed tools, and cannot be read through a path trick. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getCachedCatalog } from "../../src/api/catalog.ts";
import { GUARDS, TEXT_TEMPLATES } from "../../src/drivers/template.ts";
import { WORKFLOW_NAMES, listWorkflows, parseFrontmatter, readWorkflow } from "../../src/engine/workflows.ts";
import type { WorkflowStep } from "../../src/engine/workflows.ts";
import { policy } from "../../src/host/policy-config.ts";

const root = path.join(process.cwd(), "workflows");

function refsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (k === "$ref") out.push(...(Array.isArray(v) ? (v as string[]) : [v as string]));
      else refsIn(v, out);
    }
  }
  return out;
}
function textsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => textsIn(v, out));
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (k === "$text") out.push(v as string);
      else textsIn(v, out);
    }
  }
  return out;
}

describe("AC-25: workflow folders", () => {
  it("AC-25: the registry equals the folders on disk, and each folder holds SKILL.md and steps.json", () => {
    const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    expect([...WORKFLOW_NAMES].sort()).toEqual(dirs);
    for (const d of dirs) {
      expect(fs.existsSync(path.join(root, d, "SKILL.md")), d).toBe(true);
      expect(fs.existsSync(path.join(root, d, "steps.json")), d).toBe(true);
    }
  });

  it("AC-25: valid frontmatter (name equals the folder, description set) and the four sections", () => {
    for (const name of WORKFLOW_NAMES) {
      const raw = fs.readFileSync(path.join(root, name, "SKILL.md"), "utf8");
      expect(raw.includes("\r"), `${name} must use LF`).toBe(false);
      const { meta, body } = parseFrontmatter(raw);
      expect(meta.name).toBe(name);
      expect(meta.description?.length ?? 0).toBeGreaterThanOrEqual(20);
      expect(Object.keys(meta).sort()).toEqual(["description", "name"]);
      for (const section of ["## Inputs", "## Steps", "## Outputs", "## Limits"]) expect(body, `${name} ${section}`).toContain(section);
      const wf = readWorkflow(name);
      expect(wf?.body).toBe(body);
    }
  });

  it("the triage-issue description is the one the skill gives", () => {
    expect(readWorkflow("triage-issue")?.description).toBe(
      "Triage the newest open issue at or above a severity: read, check duplicates and runbooks, propose a board task and a team notification, each for approval.",
    );
    expect(listWorkflows()).toEqual([{ name: "triage-issue", description: readWorkflow("triage-issue")?.description }]);
  });

  it("AC-25: every tool in steps.json exists in the discovered catalog, is allowed by the policy, and has the class the step says", async () => {
    const catalog = await getCachedCatalog();
    for (const name of WORKFLOW_NAMES) {
      const wf = readWorkflow(name);
      expect(wf).not.toBeNull();
      for (const step of (wf?.steps ?? []) as WorkflowStep[]) {
        const tool = catalog.tools.find((t) => t.id === step.tool);
        expect(tool, `${name} ${step.ref} ${step.tool} is in the catalog`).toBeDefined();
        expect(tool?.listedToModel, `${step.tool} is listed to the model`).toBe(true);
        expect(policy.tools[step.tool], `${step.tool} is in policy.json`).toBeDefined();
        expect(tool?.policyClass).toBe(step.kind);
      }
    }
  });

  it("every step's arguments name only real arguments, and cover the required ones", async () => {
    const catalog = await getCachedCatalog();
    const wf = readWorkflow("triage-issue");
    for (const step of wf?.steps ?? []) {
      const tool = catalog.tools.find((t) => t.id === step.tool);
      const schema = tool?.modelInputSchema as { properties?: Record<string, unknown>; required?: string[] };
      const props = Object.keys(schema.properties ?? {});
      for (const k of Object.keys(step.args)) expect(props, `${step.ref}.${k}`).toContain(k);
      for (const r of schema.required ?? []) expect(Object.keys(step.args), `${step.ref} requires ${r}`).toContain(r);
    }
  });

  it("refs point at the request or at an earlier step; $text and guard names exist in the driver", () => {
    const wf = readWorkflow("triage-issue");
    const seen: string[] = ["request"];
    for (const step of wf?.steps ?? []) {
      for (const ref of [...refsIn(step.args), ...(step.skipIfPresent ? [step.skipIfPresent] : [])]) {
        const label = ref.slice(0, ref.indexOf("#"));
        // a step may refer to its own predecessors only
        expect(seen, `${step.ref} -> ${ref}`).toContain(label);
        expect(ref).toMatch(/^[a-z0-9]+#\//);
      }
      for (const t of textsIn(step.args)) expect(TEXT_TEMPLATES, `${step.ref} $text ${t}`).toContain(t);
      if (step.guard) expect(GUARDS).toContain(step.guard);
      seen.push(step.ref);
    }
    expect(wf?.steps.map((s) => s.ref)).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
    expect(wf?.steps.filter((s) => s.kind === "write").map((s) => s.tool)).toEqual(["board.create_task", "notify.send_message"]);
  });

  it("steps.json holds no address, URL or secret-shaped text", () => {
    const raw = fs.readFileSync(path.join(root, "triage-issue", "steps.json"), "utf8");
    expect(raw).not.toMatch(/@|https?:|token|secret|password/i);
  });
});

describe("AC-25: names cannot reach other files", () => {
  const bad = [
    "../policy",
    "..",
    ".",
    "",
    "triage-issue/..",
    "triage-issue/../triage-issue",
    "triage-issue\\..",
    "..\\policy",
    "../../package.json",
    "/etc/passwd",
    "C:\\Windows",
    "Triage-Issue",
    "TRIAGE-ISSUE",
    "triage-issue.",
    "triage-issue ",
    " triage-issue",
    "triage-issue\0",
    "triage-issue/SKILL.md",
    "__proto__",
    "constructor",
    "toString",
    "workflows",
    "unknown-workflow",
  ];
  it.each(bad)("readWorkflow(%j) is null", (name) => {
    expect(readWorkflow(name)).toBeNull();
  });
  it("a non-string is null", () => {
    expect(readWorkflow(undefined as unknown as string)).toBeNull();
    expect(readWorkflow(42 as unknown as string)).toBeNull();
    expect(readWorkflow({ toString: () => "triage-issue" } as unknown as string)).toBeNull();
  });
  it("a known name returns the same cached object each time", () => {
    expect(readWorkflow("triage-issue")).toBe(readWorkflow("triage-issue"));
  });
});

describe("workflow files are read in the form the build traces", () => {
  it("src/engine/workflows.ts reads both files with fs.readFileSync(path.join(process.cwd(), \"workflows\", name, ...))", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "src", "engine", "workflows.ts"), "utf8");
    expect(src).toContain('fs.readFileSync(path.join(process.cwd(), "workflows", name, "SKILL.md"), "utf8")');
    expect(src).toContain('fs.readFileSync(path.join(process.cwd(), "workflows", name, "steps.json"), "utf8")');
  });
});

describe("frontmatter parser", () => {
  it("reads key: value lines, strips quotes, handles CRLF, keeps colons in values", () => {
    const r = parseFrontmatter('---\r\nname: a-flow\r\ndescription: "Do this: then that."\r\n---\r\n\r\n# Title\r\nbody\r\n');
    expect(r.meta).toEqual({ name: "a-flow", description: "Do this: then that." });
    expect(r.body).toBe("# Title\nbody\n");
  });
  it("rejects a missing, unclosed, malformed or duplicate block", () => {
    expect(() => parseFrontmatter("# no block\n")).toThrow(/frontmatter/);
    expect(() => parseFrontmatter("---\nname: x\nno close\n")).toThrow(/not closed/);
    expect(() => parseFrontmatter("---\nthis is not a pair\n---\nbody")).toThrow(/bad frontmatter line/);
    expect(() => parseFrontmatter("---\nname: a\nname: b\n---\nbody")).toThrow(/duplicate/);
  });
});
