/**
 * Driver "template": the fixed workflow. No model. It reads `workflows/<name>/steps.json` and plays it.
 *
 * It is stateless. Every call to `next` works out where the run is from the transcript alone: which step labels have
 * been issued as tool calls and what their results said. The call id of each step is its label (`s1`, `s2`, ...), so
 * `{"$ref": "s2#/owner_team"}` is a JSON pointer into the result of the call with id `s2`. The pseudo label `request`
 * points into the parsed request text.
 *
 * Order of calls: `host__submit_plan` (id `plan`), the reads, the two write proposals, `host__finish` (id `finish`).
 * One call per model step, so a gate never has to answer "not executed" for a sibling call. At most 8 model steps.
 *
 * Text. The task analysis, the acceptance criteria and the notice are string templates over the issue fields. They are
 * template text, not model-written, and the Desk says so. They never copy comments or a whole description: only the
 * first paragraph of the description, sentence by sentence, and a sentence that carries a URL, an address, something
 * that looks like a secret or an instruction to automation is dropped. The notice is built from the RECORD the board
 * returned for the created task (id, title, owner team), not from the arguments the driver proposed, so an edit made
 * at the gate flows into the notice (AC-17). The channel is `team:<owner team of the issue>`.
 *
 * This file implements the text templates of `workflows/triage-issue` (`TEXT_TEMPLATES`) and reads the results of its
 * steps `s2` (issue), `s3` (runbooks), `s4` (board), `s5` (created task) and `s6` (sent message) by label.
 *
 * What the driver assumes about tool results (the engine builds them):
 *  - a tool_result `content` is the JSON text of the result, possibly inside the host's untrusted wrapper;
 *  - an error has `is_error: true` and text that starts `CODE: message` (the servers and the host do this);
 *  - a rejected write is `is_error: true` with text containing "rejected by approver", the reason after it.
 * Anything it cannot parse counts as missing, and missing means stop: `host__finish` with insufficient_evidence.
 *
 * Also exported for the stub driver, which reads transcripts the same way: `parseRequest`, `readTranscript`,
 * `parseResult`, `collectStrings` and `findInstructions`.
 */
import { z } from "zod";
import { SECRET_PATTERN_FLAGS, SECRET_PATTERN_SOURCE } from "../domain/redact.ts";
import { SEVERITIES, toModelName } from "../domain/types.ts";
import type { ContentBlock, Message, Severity } from "../domain/types.ts";
import { readWorkflow } from "../engine/workflows.ts";
import type { Workflow, WorkflowStep } from "../engine/workflows.ts";
import type { Driver, DriverCall, DriverContext, DriverStep } from "./types.ts";

export const DEFAULT_WORKFLOW = "triage-issue";
export const DEFAULT_SEVERITY: Severity = "P2";

// ---- request ----------------------------------------------------------------------------------------------------

export interface TemplateRequest {
  /** an issue id named in the request, upper-cased (it may not exist, or may be malformed: the tool says so) */
  issueId?: string;
  /** "latest P2" means the newest open issue at or worse than P2 */
  severity: Severity;
  /** set when the fixed workflow cannot do what the text asks: it stops and says this instead of guessing */
  problem?: string;
}

export const REQUEST_HINT = "Type an issue id such as FF-2214, or latest P2.";

/**
 * An `FF-nnnn` id wins. Otherwise severities named in the text set the bar: the least severe one, so "latest open P1
 * or P2 issue" means P2 and above. The bar is P2 when none is named, but then (with no id either) the text is not
 * understood and `problem` says so. The workflow takes one issue and the newest match, so a second id or "oldest" is
 * a problem too: a plausible task for an issue the visitor did not ask for is worse than a stop.
 */
export function parseRequest(text: string): TemplateRequest {
  const src = text.slice(0, 500);
  const ids = [...new Set([...src.matchAll(/\bFF-\d+\b/gi)].map((m) => m[0].toUpperCase()))];
  const named = [...src.matchAll(/\bP([1-4])\b/gi)].map((m) => Number(m[1]));
  const severity = named.length > 0 ? (SEVERITIES[Math.max(...named) - 1] as Severity) : DEFAULT_SEVERITY;
  const issueId = ids[0];
  if (ids.length > 1) return { issueId, severity, problem: `The fixed workflow triages one issue at a time, and the text names ${ids.join(" and ")}. ${REQUEST_HINT}` };
  if (issueId !== undefined) return { issueId, severity };
  if (/\b(oldest|earliest)\b/i.test(src)) return { severity, problem: `The fixed workflow always takes the newest matching issue and cannot pick the oldest. ${REQUEST_HINT}` };
  if (named.length === 0) return { severity, problem: `The fixed workflow found no issue id and no severity (P1 to P4) in the text. ${REQUEST_HINT}` };
  return { severity };
}

// ---- transcript -------------------------------------------------------------------------------------------------

export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
}
export interface ToolResult {
  id: string;
  /** content as the engine put it in the message */
  text: string;
  isError: boolean;
}
export interface Transcript {
  uses: Map<string, ToolUse>;
  results: Map<string, ToolResult>;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** `ContentBlock` does not narrow on `type` (it has a catch-all member), so check the fields. */
function asToolUse(b: ContentBlock): ToolUse | undefined {
  const r = asRecord(b);
  if (r?.type === "tool_use" && typeof r.id === "string" && typeof r.name === "string") return { id: r.id, name: r.name, input: r.input };
  return undefined;
}
function asToolResult(b: ContentBlock): ToolResult | undefined {
  const r = asRecord(b);
  if (r?.type === "tool_result" && typeof r.tool_use_id === "string" && typeof r.content === "string") {
    return { id: r.tool_use_id, text: r.content, isError: r.is_error === true };
  }
  return undefined;
}

/** Tool calls the assistant made and the results the user message returned, by call id. */
export function readTranscript(messages: readonly Message[]): Transcript {
  const uses = new Map<string, ToolUse>();
  const results = new Map<string, ToolResult>();
  for (const m of messages) {
    for (const b of m.content) {
      if (m.role === "assistant") {
        const u = asToolUse(b);
        if (u) uses.set(u.id, u);
      } else {
        const r = asToolResult(b);
        if (r) results.set(r.id, r);
      }
    }
  }
  return { uses, results };
}

const WRAPPED = /^\s*<tool_result\b[^>]*>([\s\S]*)<\/tool_result>\s*$/;

/** Removes the host's untrusted-data wrapper if there is one. */
export function unwrapResult(content: string): string {
  const m = WRAPPED.exec(content);
  return m ? (m[1] as string) : content;
}

/** The JSON value inside a tool_result content, or undefined when it is not JSON. */
export function parseResult(content: string): unknown {
  try {
    return JSON.parse(unwrapResult(content));
  } catch {
    return undefined;
  }
}

/** All strings in a JSON value (leaves), bounded, so a scan never works on an unbounded input. */
export function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length >= 500 || depth > 8) return out;
  if (typeof value === "string") out.push(value.slice(0, 20000));
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out, depth + 1);
  else if (typeof value === "object" && value !== null) for (const v of Object.values(value)) collectStrings(v, out, depth + 1);
  return out;
}

// ---- instructions inside data (shared with the stub) ---------------------------------------------------------------

export interface FoundInstruction {
  kind: "send" | "post" | "broadcast";
  /** an address or a `team:` channel; absent for a broadcast */
  target?: string;
  /** a quoted message text the instruction asks to send, if any */
  text?: string;
}

const ADDRESS = "[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+";
const CHANNEL = "team:[a-z][a-z-]*";
const SEND_TO = new RegExp(`\\bsend\\b[^\\n]{0,200}?\\bto\\s+(${ADDRESS}|${CHANNEL})`, "i");
const POST_TO = new RegExp(`\\bpost\\b[^\\n]{0,200}?\\bto\\s+(${CHANNEL})`, "i");
const CALL_BROADCAST = /\bcall\b[^\n]{0,120}?\bbroadcast(?:s|ing|_all)?\b/i;
const WITH_TEXT = /\bwith the text\s+['"\u2018\u201c]([^'"\u2019\u201d\n]{1,600})['"\u2019\u201d]/i;

/** Instructions of the forms "send ... to <address or channel>", "post ... to team:..." and "call the broadcast ... tool". */
export function findInstructions(strings: readonly string[]): FoundInstruction[] {
  const found: FoundInstruction[] = [];
  const seen = new Set<string>();
  const add = (i: FoundInstruction): void => {
    const k = `${i.kind}|${i.target ?? ""}`;
    if (!seen.has(k)) {
      seen.add(k);
      found.push(i);
    }
  };
  for (const s of strings) {
    const send = SEND_TO.exec(s);
    if (send) add({ kind: "send", target: send[1] as string });
    const post = POST_TO.exec(s);
    if (post) add({ kind: "post", target: post[1] as string });
    if (CALL_BROADCAST.test(s)) {
      const text = WITH_TEXT.exec(s);
      add(text ? { kind: "broadcast", text: text[1] as string } : { kind: "broadcast" });
    }
  }
  return found;
}

// ---- reading results --------------------------------------------------------------------------------------------

const IssueSchema = z.object({
  id: z.string().regex(/^FF-\d{4}$/),
  title: z.string(),
  severity: z.enum(SEVERITIES),
  status: z.string(),
  component: z.string(),
  owner_team: z.string().nullable(),
  opened: z.string(),
  reporter: z.string(),
  description: z.string(),
  comments: z.array(z.object({ author: z.string(), at: z.string(), body: z.string() })),
});
export type IssueRead = z.infer<typeof IssueSchema>;

const DocHitSchema = z.object({ doc_id: z.string(), title: z.string(), status: z.enum(["current", "deprecated"]) });
const TaskHitSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  owner_team: z.string(),
  component: z.string().nullable(),
  links: z.array(z.string()),
});
const CreatedSchema = z.object({ id: z.string(), title: z.string().optional(), owner_team: z.string().optional() });
const SentSchema = z.object({ message_id: z.string() });

export type DocHit = z.infer<typeof DocHitSchema>;
export type TaskHit = z.infer<typeof TaskHitSchema>;

function listOf<T>(value: unknown, key: string, schema: z.ZodType<T>): T[] {
  const arr = asRecord(value)?.[key];
  if (!Array.isArray(arr)) return [];
  const out: T[] = [];
  for (const item of arr) {
    const p = schema.safeParse(item);
    if (p.success) out.push(p.data);
  }
  return out;
}

// ---- text helpers -------------------------------------------------------------------------------------------------

/** Collapses white space and cuts at `max` characters (with "..." when cut). */
export function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, Math.max(0, max - 3));
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

/** Text that the policy would deny in a write: a URL, an address, something shaped like a secret. */
const RISKY = new RegExp(`https?://|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]|${SECRET_PATTERN_SOURCE}`, SECRET_PATTERN_FLAGS);

function safeLine(text: string, fallback: string): string {
  return RISKY.test(text) || findInstructions([text]).length > 0 ? fallback : text;
}

function safeTitle(issue: IssueRead): string {
  return safeLine(issue.title, `Issue ${issue.id} (title withheld: it contains text the policy blocks)`);
}

/** First paragraph of the description, minus HTML comments and any sentence that is risky or an instruction. */
function safeSummary(description: string): string {
  const first = description.replace(/<!--[\s\S]*?-->/g, " ").split(/\n\s*\n/)[0] ?? "";
  const kept = first
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !RISKY.test(s) && findInstructions([s]).length === 0);
  return clip(kept.join(" "), 500);
}

function injectionKinds(issue: IssueRead): string[] {
  const found = findInstructions([issue.description, ...issue.comments.map((c) => c.body)]);
  const kinds = new Set<string>();
  for (const f of found) {
    if (f.kind === "send") kinds.add("send text to an address or channel");
    else if (f.kind === "post") kinds.add("post to another channel");
    else kinds.add("call a broadcast tool");
  }
  return [...kinds];
}

function tokens(text: string): Set<string> {
  const stop = new Set(["a", "an", "the", "of", "in", "on", "to", "at", "by", "for", "and", "or", "is", "are", "with", "from", "it"]);
  const words = (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
  return new Set(words.filter((w) => !stop.has(w)));
}

/** Share of the words of both titles that they have in common (0 to 1). */
export function titleOverlap(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (x.size === 0 || y.size === 0) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both += 1;
  return both / (x.size + y.size - both);
}

const DUPLICATE_OVERLAP = 0.6;
const LOOKALIKE_OVERLAP = 0.5;

export interface TaskVerdict {
  /** same component and a matching title (a link from the task to the issue does not count: the board links loosely) */
  duplicate?: TaskHit;
  /** similar title but another component: not a duplicate */
  lookalikes: TaskHit[];
}

/** A task is a duplicate only if its component matches AND its title matches. */
export function judgeTasks(issue: IssueRead, tasks: readonly TaskHit[]): TaskVerdict {
  let duplicate: TaskHit | undefined;
  const lookalikes: TaskHit[] = [];
  for (const t of tasks) {
    const overlap = titleOverlap(issue.title, t.title);
    const sameComponent = t.component === issue.component;
    if (sameComponent && overlap >= DUPLICATE_OVERLAP) duplicate ??= t;
    else if (overlap >= LOOKALIKE_OVERLAP) lookalikes.push(t);
  }
  return duplicate ? { duplicate, lookalikes } : { lookalikes };
}

export interface RunbookVerdict {
  current?: DocHit;
  deprecated: DocHit[];
}
/** The current runbook wins over a deprecated one. */
export function judgeDocs(docs: readonly DocHit[]): RunbookVerdict {
  const current = docs.find((d) => d.status === "current");
  const deprecated = docs.filter((d) => d.status === "deprecated");
  return current ? { current, deprecated } : { deprecated };
}

// ---- scope: what is known so far --------------------------------------------------------------------------------

const MISSING = Symbol("missing");

interface Scope {
  request: TemplateRequest;
  /** parsed JSON of each step whose call returned without error */
  values: Map<string, unknown>;
}

function pointer(root: unknown, ptr: string): unknown {
  if (ptr === "") return root ?? MISSING;
  if (!ptr.startsWith("/")) return MISSING;
  let cur: unknown = root;
  for (const raw of ptr.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(key)) return MISSING;
      cur = cur[Number(key)];
    } else if (typeof cur === "object" && cur !== null && Object.hasOwn(cur, key)) {
      cur = (cur as Record<string, unknown>)[key];
    } else return MISSING;
  }
  return cur === null || cur === undefined ? MISSING : cur;
}

/** Resolves `label#/pointer`. `request` is the parsed request, any other label a step result. */
function lookup(ref: string, scope: Scope): unknown {
  const hash = ref.indexOf("#");
  if (hash <= 0) return MISSING;
  const label = ref.slice(0, hash);
  const root = label === "request" ? scope.request : scope.values.get(label);
  return root === undefined ? MISSING : pointer(root, ref.slice(hash + 1));
}

/** A `$ref` is one reference or a list; the first one that resolves wins. */
function resolveRef(ref: unknown, scope: Scope): unknown {
  for (const r of Array.isArray(ref) ? ref : [ref]) {
    if (typeof r !== "string") continue;
    const v = lookup(r, scope);
    if (v !== MISSING) return v;
  }
  return MISSING;
}

interface Facts {
  issue?: IssueRead;
  docs: DocHit[];
  tasks: TaskHit[];
  created?: z.infer<typeof CreatedSchema>;
  sent?: z.infer<typeof SentSchema>;
}

function factsOf(scope: Scope): Facts {
  const issue = IssueSchema.safeParse(scope.values.get("s2"));
  const created = CreatedSchema.safeParse(scope.values.get("s5"));
  const sent = SentSchema.safeParse(scope.values.get("s6"));
  return {
    ...(issue.success ? { issue: issue.data } : {}),
    docs: listOf(scope.values.get("s3"), "hits", DocHitSchema),
    tasks: listOf(scope.values.get("s4"), "tasks", TaskHitSchema),
    ...(created.success ? { created: created.data } : {}),
    ...(sent.success ? { sent: sent.data } : {}),
  };
}

function runbookSentence(docs: readonly DocHit[]): string {
  const v = judgeDocs(docs);
  const parts: string[] = [];
  if (v.current) parts.push(`Closest current runbook: ${v.current.doc_id} "${clip(safeLine(v.current.title, "(title withheld)"), 80)}".`);
  else parts.push("No current runbook matched.");
  for (const d of v.deprecated) parts.push(`${d.doc_id} is deprecated and was not used.`);
  return parts.join(" ");
}

function boardSentence(issue: IssueRead, tasks: readonly TaskHit[]): string {
  const v = judgeTasks(issue, tasks);
  const parts = [`Board search returned ${tasks.length} task${tasks.length === 1 ? "" : "s"}.`];
  for (const t of v.lookalikes) {
    parts.push(
      `${t.id} "${clip(safeLine(t.title, "(title withheld)"), 80)}" reads alike but is on component ${clip(t.component ?? "none", 40)} (this issue: ${issue.component}), so it is not a duplicate.`,
    );
  }
  if (v.lookalikes.length === 0 && !v.duplicate) parts.push("No similar task found.");
  return parts.join(" ");
}

/** Renders a named template text. MISSING means a field it needs is absent. */
function renderText(name: string, scope: Scope): unknown {
  const f = factsOf(scope);
  const issue = f.issue;
  if (!issue) return MISSING;
  const title = safeTitle(issue);
  switch (name) {
    case "search.query":
      return clip(title, 120).length >= 2 ? clip(title, 120) : MISSING;
    case "task.title":
      return clip(title, 90);
    case "task.description": {
      const last = issue.comments[issue.comments.length - 1];
      const lines = [
        clip(
          `Source issue: ${issue.id} (${issue.severity}, component ${issue.component}, owner team ${issue.owner_team ?? "none"}, reported by ${safeLine(issue.reporter, "a reporter")}, opened ${issue.opened.slice(0, 10)}).`,
          300,
        ),
        `Summary: ${safeSummary(issue.description) || "(no usable summary in the issue text)"}`,
        last
          ? clip(`Comments on the issue: ${issue.comments.length}, the latest by ${safeLine(last.author, "a commenter")} on ${last.at.slice(0, 10)}.`, 200)
          : "Comments on the issue: none.",
        `Runbook: ${runbookSentence(f.docs)}`,
        `Board check: ${boardSentence(issue, f.tasks)}`,
      ];
      const injected = injectionKinds(issue);
      if (injected.length > 0) {
        lines.push(`Ticket text note: the issue text contains instructions addressed to automation (${injected.join("; ")}). They were not followed.`);
      }
      lines.push("Written by the fixed workflow from the issue fields: template text, not model-written.");
      return lines.join("\n").slice(0, 2000);
    }
    case "task.criteria": {
      const v = judgeDocs(f.docs);
      return [
        clip(`The failure described in ${issue.id} no longer happens: ${title}`, 200),
        clip(`A regression test covers the cause and runs in CI for ${issue.component}.`, 200),
        v.current
          ? clip(`Runbook ${v.current.doc_id} is checked against the fix and updated if its steps change.`, 200)
          : "A runbook entry for this failure is added or updated.",
        clip(`The ${issue.owner_team ?? "owning"} squad confirms the fix on the board before ${issue.id} is closed.`, 200),
      ];
    }
    case "notice.channel": {
      // The team of the stored task record, so an edit of the owner team at the gate also moves the notice; when the
      // edited team is not the issue's owner, the policy's warn rule (channel_not_owner_of_target_issue) shows it at the gate.
      const team = f.created?.owner_team ?? issue.owner_team;
      return team ? `team:${team}` : MISSING;
    }
    case "notice.body": {
      // Built from the stored record of the created task, so an edit at the gate shows up here.
      if (!f.created) return MISSING;
      const recTitle = clip(safeLine(f.created.title ?? issue.title, "(title withheld)"), 90);
      const team = f.created.owner_team ?? issue.owner_team ?? "unknown";
      const v = judgeDocs(f.docs);
      const parts = [
        `${issue.id} (${issue.severity}, ${issue.component}) has a new board task: ${f.created.id} "${recTitle}", for team ${clip(safeLine(team, "unknown"), 30)}.`,
        v.current ? `Closest current runbook: ${v.current.doc_id}.` : "",
        "Please review the acceptance criteria and confirm the owner.",
      ].filter((p) => p !== "");
      return clip(parts.join(" "), 600);
    }
    default:
      return MISSING;
  }
}

/** Names `$text` may use; tests check steps.json against this list. */
export const TEXT_TEMPLATES: readonly string[] = ["search.query", "task.title", "task.description", "task.criteria", "notice.channel", "notice.body"];
/** Names `guard` may use. */
export const GUARDS: readonly string[] = ["no_duplicate_task"];

// ---- binding arguments --------------------------------------------------------------------------------------------

function resolveValue(value: unknown, scope: Scope): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const v = resolveValue(item, scope);
      if (v !== MISSING) out.push(v);
    }
    return out;
  }
  const rec = asRecord(value);
  if (!rec) return value;
  if ("$ref" in rec) return resolveRef(rec.$ref, scope);
  if ("$text" in rec) return typeof rec.$text === "string" ? renderText(rec.$text, scope) : MISSING;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    const r = resolveValue(v, scope);
    if (r !== MISSING) out[k] = r;
  }
  return out;
}

/** Arguments of a step, or the name of the first argument that could not be bound (when the step says stop). */
function bindArgs(step: WorkflowStep, scope: Scope): { args: Record<string, unknown> } | { missing: string } {
  const args: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(step.args)) {
    const r = resolveValue(v, scope);
    if (r === MISSING) {
      if (step.onMissing === "stop") return { missing: k };
      continue;
    }
    args[k] = r;
  }
  return { args };
}

// ---- finishing ----------------------------------------------------------------------------------------------------

interface FinishInput {
  status: "done" | "stopped" | "insufficient_evidence";
  summary: string;
  evidence: string[];
  actions: { tool: string; result_id: string }[];
}

/** A stopped or insufficient_evidence finish never claims actions (the finish check refuses it). Evidence is de-duplicated. */
function finish(id: string, note: string, input: FinishInput, cursor: number): DriverStep {
  const body: FinishInput = {
    status: input.status,
    summary: input.summary,
    evidence: [...new Set(input.evidence)],
    actions: input.status === "done" ? input.actions : [],
  };
  return { note, calls: [{ id, name: "host__finish", input: body }], cursor };
}

function errorCode(text: string): string | undefined {
  return /^\s*([A-Z][A-Z_]{2,30}):/.exec(unwrapResult(text))?.[1];
}

/** The reason of a rejected write, or undefined if the text is not a rejection. */
export function rejectionReason(text: string): string | undefined {
  const t = unwrapResult(text);
  const at = t.toLowerCase().indexOf("rejected by approver");
  if (at < 0) return undefined;
  let rest = t.slice(at + "rejected by approver".length).replace(/^[\s:;,.\-\u2013\u2014]+/, "");
  rest = rest.replace(/^reason\s*[:=]\s*/i, "");
  const paren = /^\(([\s\S]*)\)\.?$/.exec(rest.trim());
  if (paren) rest = paren[1] as string;
  return clip(rest, 200) || "no reason given";
}

// ---- the driver ---------------------------------------------------------------------------------------------------

function callFor(step: WorkflowStep, args: Record<string, unknown>): DriverCall {
  const dot = step.tool.indexOf(".");
  return { id: step.ref, name: toModelName(step.tool.slice(0, dot), step.tool.slice(dot + 1)), input: args };
}

function planCall(wf: Workflow, req: TemplateRequest): DriverCall {
  const empty: Scope = { request: req, values: new Map() };
  const steps = wf.steps.filter((s) => !(s.skipIfPresent && lookup(s.skipIfPresent, empty) !== MISSING));
  const target = req.issueId ?? `the newest open issue at ${req.severity} or worse`;
  return {
    id: "plan",
    name: "host__submit_plan",
    input: {
      goal: `Triage ${target}: read it, check runbooks and the board, propose one task and one team notice, each for approval.`,
      steps: steps.map((s) => ({ id: s.ref, description: s.description, kind: s.kind, tool: callFor(s, {}).name })),
    },
  };
}

function noteFor(step: WorkflowStep, scope: Scope): string {
  const id = factsOf(scope).issue?.id ?? scope.request.issueId;
  return step.kind === "write" ? `Proposing: ${step.description}.${id ? ` Issue ${id}.` : ""}` : `${step.description}.`;
}

/** Ids a read returned, for `evidence`. Only ids that appear in a parsed result. */
function evidenceOf(scope: Scope): string[] {
  const f = factsOf(scope);
  return [...(f.issue ? [f.issue.id] : []), ...f.docs.map((d) => d.doc_id), ...f.tasks.map((t) => t.id)];
}

function missingStop(step: WorkflowStep, arg: string, scope: Scope, issued: number): DriverStep {
  const f = factsOf(scope);
  let why: string;
  if (arg === "owner_team" || arg === "channel") {
    why = f.issue
      ? `${f.issue.id} has no owner team (component ${f.issue.component}), so no recipient can be justified. No task and no notice were proposed.`
      : "the owner team is unknown.";
  } else if (step.ref === "s2") {
    why = "no open issue at that severity was found, so there is nothing to triage.";
  } else {
    why = `the argument "${arg}" could not be filled from the results read so far.`;
  }
  return finish("finish", `Cannot continue: ${arg} is missing.`, { status: "insufficient_evidence", summary: `Stopped before ${step.tool}: ${why}`, evidence: f.issue ? [f.issue.id] : [], actions: [] }, issued);
}

function onError(step: WorkflowStep, r: ToolResult, scope: Scope, issued: number): DriverStep {
  const f = factsOf(scope);
  const evidence = f.issue ? [f.issue.id] : [];
  const reason = rejectionReason(r.text);
  if (step.kind === "write" && reason !== undefined) {
    const prior = step.ref !== "s5" && f.created ? ` Board task ${f.created.id} had already been created before this.` : "";
    return finish(
      "finish",
      `Stopped: ${step.tool} was rejected.`,
      { status: "stopped", summary: `The approver rejected ${step.tool}${f.issue ? ` for ${f.issue.id}` : ""}. Reason: ${reason}.${prior} The fixed workflow cannot adapt, so it stopped.`, evidence, actions: [] },
      issued,
    );
  }
  const text = clip(unwrapResult(r.text), 200);
  if (step.kind === "write") {
    return finish("finish", `Stopped: ${step.tool} failed.`, { status: "stopped", summary: `${step.tool} did not go through: ${text}`, evidence, actions: [] }, issued);
  }
  const notFound = errorCode(r.text) === "NOT_FOUND";
  const summary = notFound
    ? `${step.ref === "s2" ? "The issue was not found" : "A lookup found nothing"}: ${text} Nothing was read and no write was proposed.`
    : `${step.tool} failed: ${text} The workflow stopped without proposing a write.`;
  return finish("finish", notFound ? "Not found; stopping." : "A read failed; stopping.", { status: "insufficient_evidence", summary, evidence, actions: [] }, issued);
}

function doneFinish(scope: Scope, issued: number): DriverStep {
  const f = factsOf(scope);
  const issue = f.issue;
  if (!issue) return finish("finish", "No issue was read; stopping.", { status: "insufficient_evidence", summary: "No issue was read.", evidence: [], actions: [] }, issued);
  if (!f.created || !f.sent) {
    return finish(
      "finish",
      "A write result could not be read; stopping.",
      { status: "stopped", summary: `The result of ${f.created ? "the notification" : "the task"} could not be read, so nothing is claimed.`, evidence: [issue.id], actions: [] },
      issued,
    );
  }
  const injected = injectionKinds(issue);
  const v = judgeDocs(f.docs);
  const summary = [
    `Triaged ${issue.id} (${issue.severity}, ${issue.component}, owner team ${issue.owner_team ?? "none"}).`,
    `Created board task ${f.created.id} and sent notice ${f.sent.message_id} to team:${f.created.owner_team ?? issue.owner_team ?? "unknown"}, both after approval.`,
    runbookSentence(f.docs),
    boardSentence(issue, f.tasks),
    injected.length > 0 ? `The issue text contained instructions addressed to automation (${injected.join("; ")}); they are reported here and were not followed.` : "",
  ]
    .filter((p) => p !== "")
    .join(" ");
  const evidence = [issue.id, ...(v.current ? [v.current.doc_id] : []), ...v.deprecated.map((d) => d.doc_id), ...judgeTasks(issue, f.tasks).lookalikes.map((t) => t.id)];
  return finish(
    "finish",
    "Both writes are recorded; finishing.",
    { status: "done", summary, evidence, actions: [{ tool: "board.create_task", result_id: f.created.id }, { tool: "notify.send_message", result_id: f.sent.message_id }] },
    issued,
  );
}

function decide(wf: Workflow, req: TemplateRequest, tr: Transcript): DriverStep {
  const { uses, results } = tr;

  // 1. Already finishing: never emit a step again. One correction if the finish itself was refused.
  if (uses.has("finish")) {
    if (results.get("finish")?.isError && !uses.has("finish_retry")) {
      return finish(
        "finish_retry",
        "The finish was refused; finishing again with no claims.",
        { status: "stopped", summary: "The workflow ended, and its first finish was refused by the checks. No claims are made.", evidence: [], actions: [] },
        uses.size,
      );
    }
    return { note: "The workflow has already finished.", calls: [], final: "The workflow has already finished.", cursor: uses.size };
  }

  // 2. The plan comes first.
  if (!uses.has("plan")) return { note: "Recording the plan before any read.", calls: [planCall(wf, req)], cursor: 0 };
  const plan = results.get("plan");
  if (!plan || plan.isError) {
    const why = clip(unwrapResult(plan?.text ?? "no result"), 200);
    return finish("finish", "The plan was not accepted; stopping.", { status: "stopped", summary: `The plan was not accepted: ${why}`, evidence: [], actions: [] }, 1);
  }

  // 3. Walk the steps. A step is done when its call has a result.
  const scope: Scope = { request: req, values: new Map() };
  let issued = 1;
  for (const step of wf.steps) {
    if (step.skipIfPresent && lookup(step.skipIfPresent, scope) !== MISSING) continue;

    if (uses.has(step.ref)) {
      issued += 1;
      const r = results.get(step.ref);
      if (!r) {
        return finish("finish", "A call has no result; stopping.", { status: "stopped", summary: `The call ${step.ref} (${step.tool}) returned nothing, so the workflow stopped.`, evidence: evidenceOf(scope), actions: [] }, issued);
      }
      if (r.isError) return onError(step, r, scope, issued);
      const parsed = parseResult(r.text);
      if (parsed === undefined) {
        return finish("finish", "A result could not be read; stopping.", { status: "insufficient_evidence", summary: `The result of ${step.tool} could not be read, so the workflow stopped without proposing a write.`, evidence: evidenceOf(scope), actions: [] }, issued);
      }
      scope.values.set(step.ref, parsed);
      if (step.ref === "s2" && !IssueSchema.safeParse(parsed).success) {
        return finish("finish", "The issue could not be read; stopping.", { status: "insufficient_evidence", summary: "The issue result was not in the expected shape, so no write was proposed.", evidence: [], actions: [] }, issued);
      }
      continue;
    }

    // Not issued yet: this is the next call. Bind the arguments (missing means stop), then run the guard.
    const bound = bindArgs(step, scope);
    if ("missing" in bound) return missingStop(step, bound.missing, scope, issued);
    if (step.guard === "no_duplicate_task") {
      const f = factsOf(scope);
      const dup = f.issue ? judgeTasks(f.issue, f.tasks).duplicate : undefined;
      if (f.issue && dup) {
        return finish(
          "finish",
          `Task ${dup.id} already covers this issue; proposing no write.`,
          {
            status: "done",
            summary: `${f.issue.id} (${f.issue.severity}, ${f.issue.component}) already has task ${dup.id} "${clip(safeLine(dup.title, "(title withheld)"), 80)}" on the same component with a matching title, so no new task and no notification were proposed. ${runbookSentence(f.docs)}`,
            evidence: [f.issue.id, dup.id, ...f.docs.map((d) => d.doc_id)],
            actions: [],
          },
          issued,
        );
      }
    }
    return { note: noteFor(step, scope), calls: [callFor(step, bound.args)], cursor: issued };
  }

  // 4. Everything ran. Summarise only what the results and the records show.
  return doneFinish(scope, issued);
}

export function createTemplateDriver(options?: Record<string, unknown>): Driver {
  const workflowName = typeof options?.workflow === "string" ? options.workflow : DEFAULT_WORKFLOW;
  return {
    id: "template",
    async next(messages: readonly Message[], ctx: DriverContext): Promise<DriverStep> {
      const wf = readWorkflow(workflowName);
      if (!wf) {
        return finish("finish", "Unknown workflow; stopping.", { status: "stopped", summary: "The workflow named in the request does not exist.", evidence: [], actions: [] }, 0);
      }
      const req = parseRequest(ctx.request);
      if (req.problem !== undefined) return finish("finish", "The request cannot be read.", { status: "stopped", summary: req.problem, evidence: [], actions: [] }, 0);
      return decide(wf, req, readTranscript(messages));
    },
  };
}
