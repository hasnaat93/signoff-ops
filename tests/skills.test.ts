/**
 * AC-25: the workflow template (`workflows/*` SKILL.md + steps.json) and the developer skill (`.claude/skills/*`)
 * are well formed, and what they name is real.
 *
 * The checks live in small functions (`skillProblems`, `npmScriptProblems`, `brokenLinks`, `settingsProblems`) that are
 * also run against bad samples, so a check that stopped checking would fail here.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "../src/engine/workflows.ts";
import { createInMemoryHost } from "../src/host/mcp-host.ts";
import { policy } from "../src/host/policy-config.ts";
import type { ServerContext } from "../src/servers/common.ts";
import { getWorld } from "../src/world/generate.ts";
import { EffectsLedger } from "../src/world/world.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

const SECTIONS = ["Inputs", "Steps", "Outputs", "Limits"] as const;

interface SkillFile {
  /** repo-relative path with forward slashes */
  file: string;
  folder: string;
  kind: "workflow" | "developer";
}

function skillFiles(): SkillFile[] {
  const out: SkillFile[] = [];
  for (const [dir, kind] of [
    ["workflows", "workflow"],
    [".claude/skills", "developer"],
  ] as const) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.isDirectory()) out.push({ file: `${dir}/${e.name}/SKILL.md`, folder: e.name, kind });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** Everything wrong with one SKILL.md. Empty means valid. */
function skillProblems(text: string, folder: string): string[] {
  const problems: string[] = [];
  if (text.includes("\r")) problems.push("uses CRLF line endings");
  let meta: Record<string, string>;
  let body: string;
  try {
    ({ meta, body } = parseFrontmatter(text));
  } catch (err) {
    return [...problems, `frontmatter: ${err instanceof Error ? err.message : String(err)}`];
  }
  if (meta.name !== folder) problems.push(`name "${meta.name ?? ""}" is not the folder name "${folder}"`);
  const description = meta.description ?? "";
  if (description.trim() === "") problems.push("description is empty");
  if (description.length >= 1024) problems.push(`description is ${description.length} characters (limit 1023)`);
  let last = -1;
  for (const s of SECTIONS) {
    const at = body.search(new RegExp(`^## ${s}\\s*$`, "m"));
    if (at < 0) problems.push(`missing section "## ${s}"`);
    else {
      if (at < last) problems.push(`section "## ${s}" is out of order`);
      last = at;
      const rest = body.slice(at).split("\n").slice(1);
      const next = rest.findIndex((l) => l.startsWith("## "));
      const content = (next < 0 ? rest : rest.slice(0, next)).join("\n").trim();
      if (content === "") problems.push(`section "## ${s}" is empty`);
    }
  }
  return problems;
}

/** `npm run x`, `npm test` and `npm start` mentions that name no script in package.json. */
function npmScriptProblems(text: string, scripts: Record<string, string>): string[] {
  const named = new Set<string>();
  for (const m of text.matchAll(/\bnpm run ([A-Za-z][\w:.-]*)/g)) named.add(m[1] as string);
  for (const m of text.matchAll(/\bnpm (test|start)\b/g)) named.add(m[1] as string);
  return [...named].filter((n) => !Object.hasOwn(scripts, n)).map((n) => `npm script "${n}" does not exist`);
}

/** Relative Markdown links `](target)` whose file is missing. `dir` is where the document sits. */
function brokenLinks(text: string, dir: string): string[] {
  const broken: string[] = [];
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = (m[1] as string).split("#")[0] as string;
    if (target === "" || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    if (!fs.existsSync(path.resolve(dir, target))) broken.push(m[1] as string);
  }
  return broken;
}

function keysDeep(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => keysDeep(v, out));
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      keysDeep(v, out);
    }
  }
  return out;
}

function settingsProblems(raw: string): string[] {
  const problems: string[] = [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return ["not valid JSON"];
  }
  if (keysDeep(json).some((k) => k.toLowerCase() === "hooks")) problems.push("contains a hooks key");
  if (JSON.stringify(json) !== JSON.stringify({ permissions: { deny: ["Read(.env*)"] } })) {
    problems.push('is not exactly {"permissions":{"deny":["Read(.env*)"]}}');
  }
  return problems;
}

/** Repo paths named in backticks (with a slash, no placeholder or glob) that do not exist. Files and folders alike. */
function missingPaths(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/`([^`\s]+)`/g)) {
    const p = m[1] as string;
    if (!p.includes("/") || /[<>*{}$:]/.test(p) || p.startsWith("node_modules/") || p.startsWith(".next/") || p.startsWith(".data/")) continue;
    if (!fs.existsSync(path.join(ROOT, p))) out.push(p);
  }
  return out;
}

const GOOD_SKILL = ["---", "name: demo", "description: Does one thing.", "---", "", "# Demo", "", "## Inputs", "- a", "", "## Steps", "1. b", "", "## Outputs", "- c", "", "## Limits", "- d", ""].join("\n");

describe("AC-25: the checks themselves catch bad input", () => {
  it("a good skill passes", () => {
    expect(skillProblems(GOOD_SKILL, "demo")).toEqual([]);
  });
  it("a wrong name, an empty or over-long description, a missing or empty section, and CRLF are each reported", () => {
    expect(skillProblems(GOOD_SKILL, "other").join()).toContain("not the folder name");
    expect(skillProblems(GOOD_SKILL.replace("Does one thing.", ""), "demo").join()).toContain("description is empty");
    expect(skillProblems(GOOD_SKILL.replace("Does one thing.", "x".repeat(1024)), "demo").join()).toContain("description is 1024 characters");
    expect(skillProblems(GOOD_SKILL.replace("## Limits\n- d\n", ""), "demo").join()).toContain('missing section "## Limits"');
    expect(skillProblems(GOOD_SKILL.replace("- c\n", ""), "demo").join()).toContain('section "## Outputs" is empty');
    expect(skillProblems(GOOD_SKILL.replace("## Steps", "## Procedure"), "demo").join()).toContain('missing section "## Steps"');
    expect(skillProblems(GOOD_SKILL.replace(/\n/g, "\r\n"), "demo").join()).toContain("CRLF");
    expect(skillProblems("# no frontmatter\n", "demo").join()).toContain("frontmatter");
  });
  it("sections out of order are reported", () => {
    const swapped = GOOD_SKILL.replace("## Inputs\n- a\n\n## Steps\n1. b\n", "## Steps\n1. b\n\n## Inputs\n- a\n");
    expect(skillProblems(swapped, "demo").join()).toContain("out of order");
  });
  it("npm script mentions that do not exist are reported", () => {
    const scripts = { test: "x", start: "x", "eval:det": "x" };
    expect(npmScriptProblems("`npm test` `npm start` `npm run eval:det -- --x`", scripts)).toEqual([]);
    expect(npmScriptProblems("`npm run nope` and `npm run eval:det`", scripts)).toEqual(['npm script "nope" does not exist']);
    expect(npmScriptProblems("`npm test`", { start: "x" })).toEqual(['npm script "test" does not exist']);
  });
  it("broken links are reported, anchors and web links are not", () => {
    const dir = path.join(ROOT, "docs");
    expect(brokenLinks("[a](design.md#x) [b](https://example.com/x) [c](#top)", dir)).toEqual([]);
    expect(brokenLinks("[a](no-such-file.md) [b](../README-missing.md#y)", dir)).toEqual(["no-such-file.md", "../README-missing.md#y"]);
  });
  it("settings with a hook, an extra permission or bad JSON are reported", () => {
    expect(settingsProblems('{"permissions":{"deny":["Read(.env*)"]}}')).toEqual([]);
    expect(settingsProblems('{"permissions":{"deny":["Read(.env*)"]},"hooks":{}}').join()).toContain("hooks");
    expect(settingsProblems('{"permissions":{"deny":["Read(.env*)"]},"x":{"Hooks":[]}}').join()).toContain("hooks");
    expect(settingsProblems('{"permissions":{"deny":["Read(.env*)"],"allow":["Bash"]}}').join()).toContain("is not exactly");
    expect(settingsProblems("{")).toEqual(["not valid JSON"]);
  });
});

describe("AC-25: skill files", () => {
  const files = skillFiles();

  it("finds the runtime workflow and the record-run developer skill", () => {
    expect(files.map((f) => f.file)).toEqual(expect.arrayContaining(["workflows/triage-issue/SKILL.md", ".claude/skills/record-run/SKILL.md"]));
  });

  it("AC-25: every SKILL.md has valid frontmatter (name equals the folder, description set and under 1024 characters) and Inputs, Steps, Outputs, Limits in that order", () => {
    for (const f of files) expect(skillProblems(read(f.file), f.folder), f.file).toEqual([]);
  });

  it("every description is valid YAML: a plain scalar has no colon-space or ' #' and no leading indicator, or the whole value is quoted", () => {
    for (const f of files) {
      const line = read(f.file).split("\n").find((l) => l.startsWith("description:")) ?? "";
      const raw = line.slice("description:".length).trim();
      if (/^"[^"]*"$/.test(raw) || /^'[^']*'$/.test(raw)) continue;
      expect(raw, f.file).not.toMatch(/:\s| #/);
      expect(raw, f.file).not.toMatch(/^[\s"'\[{>|&*!%@`-]/);
    }
  });

  it("every skill and CLAUDE.md name only npm scripts that exist in package.json", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    for (const file of [...files.map((f) => f.file), "CLAUDE.md", "docs/brief.md", "docs/rollout.md"]) {
      expect(npmScriptProblems(read(file), pkg.scripts), file).toEqual([]);
    }
  });

  it("the record-run skill names the scripts it runs and the rules it keeps", () => {
    const text = read(".claude/skills/record-run/SKILL.md");
    for (const s of ["scripts/record.ts", "eval:model", "eval:det", "tests/scrub.test.ts", "--force", "--prior-runs", "spend.json"]) expect(text, s).toContain(s);
    expect(text).toMatch(/never edit a trace/i);
    for (const f of ["scripts/record.ts", "scripts/eval-model.ts", "evals/model/cases.ts", "src/domain/results.ts"]) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(true);
  });
});

describe("AC-25: workflow tools are in the discovered catalog and allowed by policy", () => {
  it("AC-25: every tool named in workflows/*/steps.json is discovered by tools/list on a fresh in-memory host, listed to the model, and in policy.json with the class the step says", async () => {
    const context: ServerContext = { world: getWorld(), ledger: new EffectsLedger() };
    const host = await createInMemoryHost({ context, policy });
    try {
      const catalog = await host.catalog();
      expect(catalog.tools.length).toBeGreaterThan(0);
      const workflows = skillFiles().filter((f) => f.kind === "workflow");
      expect(workflows.length).toBeGreaterThan(0);
      for (const w of workflows) {
        const steps = (JSON.parse(read(`workflows/${w.folder}/steps.json`)) as { steps: { ref: string; kind: string; tool: string }[] }).steps;
        expect(steps.length, w.folder).toBeGreaterThan(0);
        for (const s of steps) {
          const label = `${w.folder} ${s.ref} ${s.tool}`;
          const tool = catalog.tools.find((t) => t.id === s.tool);
          expect(tool, `${label} is discovered`).toBeDefined();
          expect(tool?.listedToModel, `${label} is listed to the model`).toBe(true);
          expect(Object.hasOwn(policy.tools, s.tool), `${label} is in policy.json`).toBe(true);
          expect(tool?.policyClass, `${label} class`).toBe(s.kind);
          if (s.kind === "write") expect(policy.tools[s.tool]?.approval, `${label} needs approval`).toBe("required");
        }
      }
    } finally {
      await host.close();
    }
  });
});

describe("AC-25: CLAUDE.md, settings and docs", () => {
  it("CLAUDE.md names only repo paths that exist", () => {
    expect(missingPaths(read("CLAUDE.md"))).toEqual([]);
  });

  it("CLAUDE.md names the rules and the commands the task asks for", () => {
    const text = read("CLAUDE.md");
    for (const s of ["npm test", "npm run test:local", "npm run test:build", "npm run eval:det", "record-run", "policy/policy.json", "node_modules/next/dist/docs/"]) expect(text, s).toContain(s);
    expect(text).toMatch(/never edit a recorded trace/i);
    expect(text.split("\n").length).toBeLessThan(60);
  });

  it("AC-25: .claude/settings.json holds permissions.deny [\"Read(.env*)\"] and nothing else, and no hooks key", () => {
    expect(settingsProblems(read(".claude/settings.json"))).toEqual([]);
  });

  it("every relative link in docs/brief.md and docs/rollout.md resolves", () => {
    for (const f of ["docs/brief.md", "docs/rollout.md"]) expect(brokenLinks(read(f), path.join(ROOT, "docs")), f).toEqual([]);
  });

  it("the brief and rollout label the invented client and keep the baseline unmeasured", () => {
    const brief = read("docs/brief.md");
    expect(brief).toMatch(/invented/i);
    expect(brief).toMatch(/client's account/i);
    expect(brief).toMatch(/Unmeasured/);
    const rollout = read("docs/rollout.md");
    for (const s of ["shadow mode", "Two-person approval", "Kill switch", "append-only", "business-key", "What was not tested", "Messages API"]) expect(rollout, s).toContain(s);
  });
});
