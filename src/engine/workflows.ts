/**
 * Workflow templates (plan 3.10): `workflows/<name>/SKILL.md` plus `steps.json`, read with fs from `process.cwd()`.
 * The two `fs.readFileSync(path.join(process.cwd(), "workflows", name, ...))` calls below keep that exact form: with a
 * dynamic `name` the build traces every `workflows/*` file into the route (AC-24, `tests/build/nft.test.ts`).
 *
 * Names are checked twice before any file is touched: against a lower-case pattern and against the registry
 * `WORKFLOW_NAMES`. A test compares the registry with the folders on disk, so a new folder cannot be forgotten.
 * Results are cached per instance. A malformed file in the repo throws (it is a bug, caught by tests); an unknown name
 * returns null.
 *
 * SKILL.md: frontmatter with `name` (equal to the folder) and `description`, then a Markdown body.
 * steps.json: `{ "steps": [ { ref, kind, tool, description, args, onMissing?, skipIfPresent?, guard? } ] }`.
 *  - `tool` is the policy id (`tracker.get_issue`); the model-facing name is derived by the driver.
 *  - `args` values are literals, `{"$ref": "label#/json/pointer"}` (a list means "first one that resolves") or
 *    `{"$text": "name"}` (a template text the driver renders from the issue fields). `label` is a step `ref` or the
 *    pseudo label `request`.
 *  - `onMissing: "stop"`: if a binding cannot be resolved the run ends `insufficient_evidence` and no later step runs.
 *  - `skipIfPresent`: skip the step when this `$ref` resolves (the list step is not needed when the request names an issue).
 *  - `guard`: a named check the driver runs before the step; when it fails the workflow ends without that step.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkflowInfo } from "../drivers/types.ts";

export interface WorkflowStep {
  /** label; becomes the tool_use id and the `$ref` target */
  ref: string;
  kind: "read" | "write";
  /** policy id such as `tracker.get_issue` */
  tool: string;
  description: string;
  args: Record<string, unknown>;
  onMissing?: "stop";
  skipIfPresent?: string;
  guard?: string;
}
export interface Workflow extends WorkflowInfo {
  body: string;
  steps: WorkflowStep[];
}

/** Every workflow folder, by name. Kept in step with the disk by tests/drivers/workflows.test.ts. */
export const WORKFLOW_NAMES: readonly string[] = ["triage-issue"];

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

const StepSchema = z.object({
  ref: z.string().regex(/^s\d{1,2}$/),
  kind: z.enum(["read", "write"]),
  tool: z.string().regex(/^(tracker|board|notify)\.[a-z_]+$/),
  description: z.string().min(1).max(160),
  args: z.record(z.string(), z.unknown()),
  onMissing: z.literal("stop").optional(),
  skipIfPresent: z.string().optional(),
  guard: z.string().optional(),
});
const StepsFileSchema = z.object({ steps: z.array(StepSchema).min(1).max(12) });

const cache = new Map<string, Workflow>();

/** Frontmatter is `key: value` lines between two `---` lines. No nesting, no lists. */
export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const src = text.replace(/\r\n/g, "\n");
  if (!src.startsWith("---\n")) throw new Error("SKILL.md must start with a --- frontmatter block");
  const end = src.indexOf("\n---\n", 3);
  const closes = end >= 0 ? end : src.endsWith("\n---") ? src.length - 4 : -1;
  if (closes < 0) throw new Error("SKILL.md frontmatter is not closed with ---");
  const meta: Record<string, string> = {};
  for (const line of src.slice(4, closes).split("\n")) {
    if (line.trim() === "") continue;
    const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!m) throw new Error(`bad frontmatter line: ${line.slice(0, 60)}`);
    const key = m[1] as string;
    let value = (m[2] as string).trim();
    if (/^(".*"|'.*')$/.test(value) && value.length >= 2) value = value.slice(1, -1);
    if (Object.hasOwn(meta, key)) throw new Error(`duplicate frontmatter key ${key}`);
    meta[key] = value;
  }
  return { meta, body: src.slice(closes + 5).replace(/^\n+/, "") };
}

function load(name: string): Workflow {
  const skill = fs.readFileSync(path.join(process.cwd(), "workflows", name, "SKILL.md"), "utf8");
  const stepsRaw = fs.readFileSync(path.join(process.cwd(), "workflows", name, "steps.json"), "utf8");
  const { meta, body } = parseFrontmatter(skill);
  if (meta.name !== name) throw new Error(`workflow ${name}: frontmatter name is "${meta.name ?? ""}"`);
  const description = meta.description ?? "";
  if (description.length < 20 || description.length > 400) throw new Error(`workflow ${name}: description must be 20 to 400 characters`);
  const parsed = StepsFileSchema.parse(JSON.parse(stepsRaw));
  const refs = parsed.steps.map((s) => s.ref);
  if (new Set(refs).size !== refs.length) throw new Error(`workflow ${name}: duplicate step ref`);
  return { name, description, body, steps: parsed.steps as WorkflowStep[] };
}

/** Name, description of every workflow (what the system prompt lists). */
export function listWorkflows(): WorkflowInfo[] {
  return WORKFLOW_NAMES.map((n) => {
    const w = readWorkflow(n);
    if (!w) throw new Error(`workflow ${n} is registered but unreadable`);
    return { name: w.name, description: w.description };
  });
}

/** The workflow called `name`, or null for an unknown or path-like name. */
export function readWorkflow(name: string): Workflow | null {
  if (typeof name !== "string" || !NAME_PATTERN.test(name) || !WORKFLOW_NAMES.includes(name)) return null;
  const hit = cache.get(name);
  if (hit) return hit;
  const w = load(name);
  cache.set(name, w);
  return w;
}
