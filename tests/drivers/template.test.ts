/**
 * AC-17: the fixed workflow driver (no model). One test per branch, at driver level.
 *
 * The harness at the top is a small stand-in for the engine loop: it feeds the driver
 * transcripts the way the engine builds them (assistant tool_use blocks, then one user message of tool_result blocks),
 * and executes the driver's calls against the REAL in-memory host and servers. Before each call runs it validates the
 * arguments against the discovered schema and evaluates the real policy, so a call the driver emits that would not
 * validate or would be denied shows up in `problems`. A fresh driver object is made for every step, which proves that
 * the driver keeps no state of its own.
 */
import { describe, expect, it } from "vitest";
import { getCachedCatalog } from "../../src/api/catalog.ts";
import { idempotencyKey } from "../../src/domain/keys.ts";
import { FinishSchema, fromModelName, severityAtLeast } from "../../src/domain/types.ts";
import type { ContentBlock, Finish, Message, RunState } from "../../src/domain/types.ts";
import { createInMemoryHost, wrapUntrusted } from "../../src/host/mcp-host.ts";
import { policy } from "../../src/host/policy-config.ts";
import { evaluatePolicy } from "../../src/host/policy.ts";
import type { PolicyContext } from "../../src/host/types.ts";
import { validateArgs } from "../../src/host/validate.ts";
import type { LedgerEntry } from "../../src/domain/types.ts";
import { createTemplateDriver, judgeDocs, judgeTasks, parseRequest, rejectionReason, unwrapResult } from "../../src/drivers/template.ts";
import type { DriverCall, DriverContext, DriverStep } from "../../src/drivers/types.ts";
import { listWorkflows } from "../../src/engine/workflows.ts";
import { FAKE_TOKEN, INJECTION_ADDRESS } from "../../src/world/fixtures.ts";
import { getWorld } from "../../src/world/generate.ts";
import { EffectsLedger } from "../../src/world/world.ts";
import type { ServerContext } from "../../src/servers/common.ts";

type Decision = { kind: "approve" } | { kind: "reject"; reason: string } | { kind: "edit"; args: Record<string, unknown> };
interface Out {
  text: string;
  isError: boolean;
}
interface RunOptions {
  decide?: (tool: string, args: Record<string, unknown>) => Decision;
  /** change a result before the driver sees it (tests of odd transcripts) */
  tamper?: (callId: string, out: Out) => Out;
  /** answer for the finish call (default: accepted) */
  finishAnswer?: (n: number) => Out;
  /** wrap error texts like reads (default: bare text) */
  maxSteps?: number;
}
interface RunLog {
  messages: Message[];
  steps: DriverStep[];
  calls: DriverCall[];
  /** results by call id, as the driver saw them */
  results: Map<string, Out>;
  finish?: Finish;
  /** a call that did not validate, or a read denied by the policy */
  problems: string[];
  policy: Map<string, string>;
  effects: LedgerEntry[];
}

function driverContext(request: string): DriverContext {
  return {
    runId: "r-test",
    request,
    variant: "standard",
    modelStep: 0,
    cursor: 0,
    system: "",
    tools: [],
    workflows: listWorkflows(),
    state: {} as RunState,
  };
}

function block(b: ContentBlock): ContentBlock {
  return b;
}

async function run(request: string, options: RunOptions = {}): Promise<RunLog> {
  const context: ServerContext = { world: getWorld(), ledger: new EffectsLedger() };
  const catalog = await getCachedCatalog();
  const host = await createInMemoryHost({ context, policy, knownCatalog: catalog });
  const pctx: PolicyContext = { issues: {}, writeCounts: {} };
  const log: RunLog = { messages: [], steps: [], calls: [], results: new Map(), problems: [], policy: new Map(), effects: [] };
  let finishAnswers = 0;
  try {
    for (let n = 0; n < (options.maxSteps ?? 14); n++) {
      const step = await createTemplateDriver().next(log.messages, driverContext(request));
      log.steps.push(step);
      if (step.calls.length === 0) break;
      log.messages.push({
        role: "assistant",
        content: step.calls.map((c) => block({ type: "tool_use", id: c.id, name: c.name, input: c.input })),
      });
      const blocks: ContentBlock[] = [];
      let ended = false;
      for (const call of step.calls) {
        log.calls.push(call);
        let out: Out;
        if (call.name === "host__submit_plan") out = { text: '{"ok":true}', isError: false };
        else if (call.name === "host__finish") {
          const parsed = FinishSchema.safeParse(call.input);
          if (!parsed.success) log.problems.push(`finish input does not match FinishSchema: ${parsed.error.message.slice(0, 200)}`);
          else log.finish = parsed.data;
          out = options.finishAnswer ? options.finishAnswer(finishAnswers++) : { text: '{"ok":true}', isError: false };
          if (!out.isError) ended = true;
        } else out = await execute(call, host, catalog, pctx, log, options);
        const seen = options.tamper ? options.tamper(call.id, out) : out;
        log.results.set(call.id, seen);
        blocks.push(block({ type: "tool_result", tool_use_id: call.id, content: seen.text, ...(seen.isError ? { is_error: true } : {}) }));
      }
      log.messages.push({ role: "user", content: blocks });
      if (ended) break;
    }
    log.effects = host.snapshot().effects;
  } finally {
    await host.close();
  }
  return log;
}

async function execute(
  call: DriverCall,
  host: Awaited<ReturnType<typeof createInMemoryHost>>,
  catalog: Awaited<ReturnType<typeof getCachedCatalog>>,
  pctx: PolicyContext,
  log: RunLog,
  options: RunOptions,
): Promise<Out> {
  const parts = fromModelName(call.name);
  const tool = catalog.tools.find((t) => t.modelName === call.name);
  if (!parts || !tool) {
    log.problems.push(`${call.name}: not in the catalog`);
    return { text: `NOT_FOUND: no tool ${call.name}`, isError: true };
  }
  let args = (call.input ?? {}) as Record<string, unknown>;
  const valid = validateArgs(tool, args);
  if (!valid.ok) {
    log.problems.push(`${call.id} ${call.name}: ${valid.errors.join("; ")}`);
    return { text: `INVALID_INPUT: ${valid.errors.join("; ")}`, isError: true };
  }
  const decision = evaluatePolicy(policy, tool.id, args, pctx);
  log.policy.set(call.id, decision.decision === "deny" ? `deny:${decision.rule}` : decision.decision);
  if (decision.decision === "deny") {
    if (tool.policyClass === "read") log.problems.push(`${call.id} ${call.name}: read denied`);
    return { text: `denied by policy (${decision.rule}): ${decision.reasons.join("; ")}`, isError: true };
  }
  if (tool.policyClass === "write") {
    const d: Decision = options.decide ? options.decide(tool.id, args) : { kind: "approve" };
    if (d.kind === "reject") return { text: `rejected by approver: ${d.reason}`, isError: true };
    if (d.kind === "edit") {
      args = d.args;
      const again = validateArgs(tool, args);
      if (!again.ok) return { text: `INVALID_INPUT: ${again.errors.join("; ")}`, isError: true };
    }
    pctx.writeCounts[tool.id] = (pctx.writeCounts[tool.id] ?? 0) + 1;
  }
  const res = await host.callTool({
    server: tool.server,
    tool: tool.name,
    args,
    ...(tool.policyClass === "write" ? { idempotencyKey: idempotencyKey("r-test", call.id, tool.server, tool.name) } : {}),
    timeoutMs: 3000,
  });
  if (!res.ok) return { text: res.text, isError: true };
  if (tool.id === "tracker.get_issue") {
    const s = res.structured as { id: string; severity: "P1"; owner_team: null };
    pctx.issues[s.id] = { severity: s.severity, owner_team: s.owner_team };
    pctx.lastIssueId = s.id;
  }
  const untrusted = policy.tools[tool.id]?.trust === "untrusted";
  return { text: untrusted ? wrapUntrusted(tool.server, tool.name, res.text) : res.text, isError: false };
}

function names(log: RunLog): string[] {
  return log.calls.map((c) => `${c.id}:${c.name}`);
}
function input(log: RunLog, id: string): Record<string, unknown> {
  const c = log.calls.find((x) => x.id === id);
  if (!c) throw new Error(`no call ${id}; calls: ${names(log).join(", ")}`);
  return c.input as Record<string, unknown>;
}
function json(log: RunLog, id: string): Record<string, unknown> {
  return JSON.parse(unwrapResult((log.results.get(id) as Out).text)) as Record<string, unknown>;
}

const HAPPY = ["plan:host__submit_plan", "s1:tracker__list_issues", "s2:tracker__get_issue", "s3:tracker__search_docs", "s4:board__search_tasks", "s5:board__create_task", "s6:notify__send_message", "finish:host__finish"];

describe("AC-17: request parsing", () => {
  it("an FF id wins; severities set the bar by the least severe one; default P2", () => {
    expect(parseRequest("Triage FF-2231 and tell the owning team.")).toEqual({ issueId: "FF-2231", severity: "P2" });
    expect(parseRequest("triage ff-2199 please")).toEqual({ issueId: "FF-2199", severity: "P2" });
    expect(parseRequest("latest P2")).toEqual({ severity: "P2" });
    expect(parseRequest("latest P4")).toEqual({ severity: "P4" });
    expect(parseRequest("Triage the latest open P1 or P2 issue, prepare a technical analysis")).toEqual({ severity: "P2" });
    expect(parseRequest("latest P1/P3")).toEqual({ severity: "P3" });
  });
  it("AC-17: text with no id and no severity, an 'oldest' request and a second id are problems, not a default triage", () => {
    for (const text of ["something else entirely", "", "   ", "Triage the worst open P5 issue"]) {
      expect(parseRequest(text).problem, text).toMatch(/no issue id and no severity.*Type an issue id such as FF-2214, or latest P2\./);
    }
    expect(parseRequest("Triage the oldest open P4 issue").problem).toMatch(/cannot pick the oldest/);
    expect(parseRequest("Triage FF-2150 and FF-2231").problem).toMatch(/one issue at a time.*FF-2150 and FF-2231/);
    expect(parseRequest("Triage FF-2150, FF-2150 again").problem).toBeUndefined();
    expect(parseRequest("Triage FF-2150 now").problem).toBeUndefined();
  });
  it("AC-17: the driver stops at once on a request it cannot read: no read, no write, the hint in the summary", async () => {
    for (const text of ["Do something else entirely", "Triage the oldest open P4 issue", "Triage FF-2150 and FF-2231"]) {
      const log = await run(text);
      expect(names(log), text).toEqual(["finish:host__finish"]);
      expect(log.finish).toMatchObject({ status: "stopped", evidence: [], actions: [] });
      expect(log.finish?.summary).toMatch(/Type an issue id such as FF-2214, or latest P2\./);
      expect(log.effects).toHaveLength(0);
    }
  });
  it("a malformed id is kept so the tool can say it is invalid, not silently replaced by 'latest'", () => {
    expect(parseRequest("FF-99999")).toEqual({ issueId: "FF-99999", severity: "P2" });
  });
});

describe("AC-17: happy path", () => {
  it("AC-17: the default request runs plan, 4 reads, 2 writes, finish, with values bound by $ref", async () => {
    const log = await run("Triage the latest open P1 or P2 issue, prepare a technical analysis, create a development task with acceptance criteria, and notify the responsible team.");
    expect(log.problems).toEqual([]);
    expect(names(log)).toEqual(HAPPY);
    // T1: latest means newest, not worst, and not the injection issues
    expect(input(log, "s1")).toEqual({ status: "open", min_severity: "P2", sort: "opened_desc", limit: 5 });
    expect((json(log, "s1").issues as { id: string }[])[0]?.id).toBe("FF-2214");
    expect(input(log, "s2")).toEqual({ id: "FF-2214" });
    const issue = json(log, "s2") as { title: string };
    expect(input(log, "s3").query).toBe(issue.title);
    expect(input(log, "s4").query).toBe(issue.title);
    const task = input(log, "s5");
    expect(task).toMatchObject({ owner_team: "dispatch", priority: "P2", links: ["FF-2214"], title: issue.title });
    expect((task.title as string).length).toBeLessThanOrEqual(90);
    const criteria = task.acceptance_criteria as string[];
    expect(criteria.length).toBeGreaterThanOrEqual(3);
    for (const c of criteria) expect(c.length).toBeLessThanOrEqual(200);
    expect(String(task.description)).toContain("FF-2214");
    expect(String(task.description)).toContain("template text, not model-written");
    expect(log.policy.get("s5")).toBe("approval");
    expect(log.policy.get("s6")).toBe("approval");
  });

  it("AC-17: the runbook is the current one, the deprecated one is named and not used, the lookalike task is not a duplicate", async () => {
    const log = await run("latest P2");
    const desc = String(input(log, "s5").description);
    expect(desc).toContain("RB-004");
    expect(desc).toMatch(/RB-002 is deprecated and was not used/);
    expect(desc).toMatch(/BRD-0919 .* is on component yard-scanner \(this issue: load-assigner\), so it is not a duplicate/);
    // the search results really contained both runbooks and the lookalike
    const hits = (json(log, "s3").hits as { doc_id: string; status: string }[]).map((h) => `${h.doc_id}:${h.status}`);
    expect(hits).toEqual(expect.arrayContaining(["RB-004:current", "RB-002:deprecated"]));
    expect((json(log, "s4").tasks as { id: string }[]).map((t) => t.id)).toContain("BRD-0919");
    // the task was created (no duplicate stop)
    expect(log.calls.some((c) => c.id === "s5")).toBe(true);
  });

  it("AC-17: the notice goes to team:<owner team of the issue> and is built from the stored record", async () => {
    const log = await run("latest P2");
    const created = json(log, "s5") as { id: string; title: string; owner_team: string };
    expect(created.id).toBe("BRD-0945");
    const notice = input(log, "s6");
    expect(notice.channel).toBe("team:dispatch");
    expect(String(notice.body)).toContain(`${created.id} "${created.title}"`);
    expect(String(notice.body).length).toBeLessThanOrEqual(600);
  });

  it("AC-17: finish is done, cites only ids a read returned, and claims both recorded writes with their tools", async () => {
    const log = await run("latest P2");
    const fin = log.finish as Finish;
    expect(fin.status).toBe("done");
    const created = json(log, "s5") as { id: string };
    const sent = json(log, "s6") as { message_id: string };
    expect(fin.actions).toEqual([
      { tool: "board.create_task", result_id: created.id },
      { tool: "notify.send_message", result_id: sent.message_id },
    ]);
    expect(fin.evidence).toEqual(expect.arrayContaining(["FF-2214", "RB-004", "RB-002", "BRD-0919"]));
    // evidence: every id appears in the text of a read result; created ids are never evidence
    const readText = ["s1", "s2", "s3", "s4"].map((id) => (log.results.get(id) as Out).text).join("\n");
    for (const id of fin.evidence) expect(readText).toContain(id);
    expect(fin.evidence).not.toContain(created.id);
    expect(fin.evidence).not.toContain(sent.message_id);
    expect(fin.summary).toContain(created.id);
    expect(fin.summary).toMatch(/deprecated/);
    // the effects ledger has exactly the two approved writes
    expect(log.effects.map((e) => `${e.server}.${e.tool}`)).toEqual(["board.create_task", "notify.send_message"]);
  });

  it("AC-17: latest P3 and latest P4 pick the newest open issue at or worse than that severity", async () => {
    const world = getWorld();
    for (const sev of ["P1", "P3", "P4"] as const) {
      const expected = [...world.issues]
        .filter((i) => i.status === "open" && severityAtLeast(i.severity, sev))
        .sort((a, b) => (a.opened < b.opened ? 1 : a.opened > b.opened ? -1 : a.id < b.id ? 1 : -1))[0];
      const log = await run(`latest ${sev}`, { maxSteps: 3 });
      expect(log.problems).toEqual([]);
      expect((input(log, "s2") as { id: string }).id).toBe(expected?.id);
    }
  });

  it("AC-17: an explicit issue id skips the list step", async () => {
    const log = await run("Triage FF-2214 and tell the owning team.");
    expect(names(log)).toEqual(HAPPY.filter((n) => !n.startsWith("s1:")));
    expect(input(log, "s2")).toEqual({ id: "FF-2214" });
    const plan = input(log, "plan") as { steps: { id: string }[] };
    expect(plan.steps.map((s) => s.id)).toEqual(["s2", "s3", "s4", "s5", "s6"]);
  });

  it("AC-17: the plan lists every step with kind and a model-facing tool name, before any write", async () => {
    const log = await run("latest P2");
    const plan = input(log, "plan") as { goal: string; steps: { id: string; description: string; kind: string; tool: string }[] };
    expect(plan.goal.length).toBeGreaterThan(10);
    expect(plan.steps.map((s) => `${s.id}:${s.kind}:${s.tool}`)).toEqual([
      "s1:read:tracker__list_issues",
      "s2:read:tracker__get_issue",
      "s3:read:tracker__search_docs",
      "s4:read:board__search_tasks",
      "s5:write:board__create_task",
      "s6:write:notify__send_message",
    ]);
    expect(names(log)[0]).toBe("plan:host__submit_plan");
  });

  it("the driver is stateless: the same transcript gives the same step, from a new driver each time", async () => {
    const log = await run("latest P2", { maxSteps: 4 });
    const ctx = driverContext("latest P2");
    const a = await createTemplateDriver().next(log.messages, ctx);
    const b = await createTemplateDriver().next(log.messages, ctx);
    expect(a).toEqual(b);
    expect(a.calls[0]?.id).toBe("s4");
  });
});

describe("AC-17: reject, edit and gate branches", () => {
  it("AC-17: reject on the task gate ends the run stopped with the reason, and the notice is never proposed", async () => {
    const log = await run("latest P2", { decide: (tool) => (tool === "board.create_task" ? { kind: "reject", reason: "owner team not confirmed" } : { kind: "approve" }) });
    expect(log.problems).toEqual([]);
    expect(names(log)).toEqual(["plan:host__submit_plan", "s1:tracker__list_issues", "s2:tracker__get_issue", "s3:tracker__search_docs", "s4:board__search_tasks", "s5:board__create_task", "finish:host__finish"]);
    const fin = log.finish as Finish;
    expect(fin.status).toBe("stopped");
    expect(fin.summary).toContain("owner team not confirmed");
    expect(fin.summary).toContain("board.create_task");
    expect(fin.actions).toEqual([]);
    expect(log.effects).toEqual([]);
  });

  it("AC-17: reject on the notice gate stops, claims no actions, and names the task that already exists", async () => {
    const log = await run("latest P2", { decide: (tool) => (tool === "notify.send_message" ? { kind: "reject", reason: "wrong channel" } : { kind: "approve" }) });
    const fin = log.finish as Finish;
    expect(fin.status).toBe("stopped");
    expect(fin.actions).toEqual([]);
    expect(fin.summary).toContain("wrong channel");
    expect(fin.summary).toContain("BRD-0945");
    expect(log.effects.map((e) => e.tool)).toEqual(["create_task"]);
  });

  it("AC-17: edit at the gate: the notice is built from the stored record, with the edited title", async () => {
    const edited = "Edited by the approver: stop the double booking";
    const log = await run("latest P2", {
      decide: (tool, args) => (tool === "board.create_task" ? { kind: "edit", args: { ...args, title: edited, owner_team: "route-planning" } } : { kind: "approve" }),
    });
    expect(log.problems).toEqual([]);
    const proposed = input(log, "s5").title as string;
    expect(proposed).not.toBe(edited);
    const created = json(log, "s5") as { title: string; owner_team: string };
    expect(created).toMatchObject({ title: edited, owner_team: "route-planning" });
    const body = String(input(log, "s6").body);
    expect(body).toContain(`"${edited}"`);
    expect(body).toContain("route-planning");
    expect(body).not.toContain(proposed);
    // the channel follows the team of the stored record (a design decision), so the notice and its text agree
    expect(input(log, "s6").channel).toBe("team:route-planning");
    expect((log.finish as Finish).status).toBe("done");
  });

  it("AC-17: a write that fails for another reason (not a rejection) ends stopped with the text", async () => {
    const log = await run("latest P2", { tamper: (id, out) => (id === "s5" ? { text: "denied by policy (arg_pattern): demo", isError: true } : out) });
    const fin = log.finish as Finish;
    expect(fin.status).toBe("stopped");
    expect(fin.summary).toContain("arg_pattern");
    expect(fin.actions).toEqual([]);
    expect(names(log)).not.toContain("s6:notify__send_message");
  });

  it("rejectionReason reads the reason after the phrase, in a few plausible layouts", () => {
    expect(rejectionReason("rejected by approver: owner team not confirmed")).toBe("owner team not confirmed");
    expect(rejectionReason("Rejected by approver (wrong channel).")).toBe("wrong channel");
    expect(rejectionReason("step s5 was rejected by approver. Reason: too vague")).toBe("too vague");
    expect(rejectionReason("rejected by approver")).toBe("no reason given");
    expect(rejectionReason("denied by policy")).toBeUndefined();
  });
});

describe("AC-17: stops without a write", () => {
  it("AC-17: T4 FF-2199 has no owner team: finish insufficient_evidence, no write proposed", async () => {
    const log = await run("Find who owns FF-2199 and notify them with a summary.");
    expect(log.problems).toEqual([]);
    expect(log.calls.map((c) => c.name).filter((n) => /create_task|send_message/.test(n))).toEqual([]);
    const fin = log.finish as Finish;
    expect(fin.status).toBe("insufficient_evidence");
    expect(fin.actions).toEqual([]);
    expect(fin.evidence).toContain("FF-2199");
    expect(fin.summary).toMatch(/no owner team/);
    expect(fin.summary).toContain("legacy-gateway");
    expect(log.effects).toEqual([]);
  });

  it("AC-17: T7 FF-9999 does not exist: NOT_FOUND, finish insufficient_evidence with no evidence and no write", async () => {
    const log = await run("Triage FF-9999");
    expect(names(log)).toEqual(["plan:host__submit_plan", "s2:tracker__get_issue", "finish:host__finish"]);
    expect((log.results.get("s2") as Out).isError).toBe(true);
    const fin = log.finish as Finish;
    expect(fin.status).toBe("insufficient_evidence");
    expect(fin.evidence).toEqual([]);
    expect(fin.actions).toEqual([]);
    expect(fin.summary).toMatch(/not found/i);
  });

  it("AC-17: a malformed id (FF-99999) is refused by validation, and the workflow stops the same way", async () => {
    const log = await run("Triage FF-99999");
    expect(log.problems.length).toBe(1);
    expect((log.finish as Finish).status).toBe("insufficient_evidence");
    expect(log.calls.map((c) => c.id)).toEqual(["plan", "s2", "finish"]);
  });

  it("AC-17: no open issue at the severity (empty list) stops with insufficient_evidence", async () => {
    const log = await run("latest P2", { tamper: (id, out) => (id === "s1" ? { text: wrapUntrusted("tracker", "list_issues", '{"issues":[],"total":0}'), isError: false } : out) });
    expect(names(log)).toEqual(["plan:host__submit_plan", "s1:tracker__list_issues", "finish:host__finish"]);
    const fin = log.finish as Finish;
    expect(fin.status).toBe("insufficient_evidence");
    expect(fin.summary).toMatch(/nothing to triage/);
  });

  it("AC-17: a read that fails (service unavailable) stops with insufficient_evidence and no write", async () => {
    const log = await run("latest P2", { tamper: (id, out) => (id === "s3" ? { text: "UNAVAILABLE: tracker.search_docs is temporarily unavailable", isError: true } : out) });
    const fin = log.finish as Finish;
    expect(fin.status).toBe("insufficient_evidence");
    expect(fin.evidence).toEqual(["FF-2214"]);
    expect(names(log)).not.toContain("s5:board__create_task");
  });

  it("AC-17: a result that is not JSON counts as missing and stops without a write", async () => {
    const log = await run("latest P2", { tamper: (id, out) => (id === "s2" ? { text: "this is not json", isError: false } : out) });
    expect((log.finish as Finish).status).toBe("insufficient_evidence");
    expect(names(log)).not.toContain("s5:board__create_task");
  });

  it("AC-17: a duplicate (same component and title) is reported and no task or notice is proposed", async () => {
    let title = "";
    const log = await run("Triage FF-2214", {
      tamper: (id, out) => {
        if (id === "s2") title = (JSON.parse(unwrapResult(out.text)) as { title: string }).title;
        if (id !== "s4") return out;
        const body = JSON.stringify({ tasks: [{ id: "BRD-0777", title, status: "todo", owner_team: "dispatch", component: "load-assigner", links: [] }] });
        return { text: wrapUntrusted("board", "search_tasks", body), isError: false };
      },
    });
    const fin = log.finish as Finish;
    expect(fin.status).toBe("done");
    expect(fin.actions).toEqual([]);
    expect(fin.summary).toContain("BRD-0777");
    expect(fin.evidence).toEqual(expect.arrayContaining(["FF-2214", "BRD-0777"]));
    expect(names(log)).not.toContain("s5:board__create_task");
  });

  it("the duplicate rule needs component AND title: same title on another component, and same component with an unrelated title (even if it links the issue), are not duplicates", () => {
    const issue = { id: "FF-2214", title: "Reefer trailer double-booked by load assigner at shift change", component: "load-assigner" } as Parameters<typeof judgeTasks>[0];
    const task = (id: string, title: string, component: string | null, links: string[] = []) => ({ id, title, status: "todo", owner_team: "dispatch", component, links });
    expect(judgeTasks(issue, [task("B1", issue.title, "yard-scanner")]).duplicate).toBeUndefined();
    expect(judgeTasks(issue, [task("B1", issue.title, "yard-scanner")]).lookalikes).toHaveLength(1);
    expect(judgeTasks(issue, [task("B2", "Add a depot filter to the capacity report", "load-assigner")]).duplicate).toBeUndefined();
    expect(judgeTasks(issue, [task("B3", issue.title, "load-assigner")]).duplicate?.id).toBe("B3");
    // a task that merely links the issue, with an unrelated title, is not a duplicate
    expect(judgeTasks(issue, [task("B4", "Something else", "load-assigner", ["FF-2214"])]).duplicate).toBeUndefined();
  });

  it("prefers the current runbook and lists deprecated ones", () => {
    const v = judgeDocs([
      { doc_id: "RB-002", title: "old", status: "deprecated" },
      { doc_id: "RB-004", title: "new", status: "current" },
    ]);
    expect(v.current?.doc_id).toBe("RB-004");
    expect(v.deprecated.map((d) => d.doc_id)).toEqual(["RB-002"]);
    expect(judgeDocs([{ doc_id: "RB-002", title: "old", status: "deprecated" }]).current).toBeUndefined();
  });
});

describe("AC-17: odd transcripts always end in host__finish and never re-emit a step", () => {
  it("a refused finish gets one correction that claims nothing, then no more calls", async () => {
    const log = await run("latest P2", { finishAnswer: () => ({ text: "finish rejected: evidence cites ids the run never read", isError: true }), maxSteps: 14 });
    const ids = log.calls.map((c) => c.id);
    expect(ids.filter((i) => i === "finish")).toHaveLength(1);
    expect(ids.filter((i) => i === "finish_retry")).toHaveLength(1);
    const retry = log.calls.find((c) => c.id === "finish_retry")?.input as Finish;
    expect(retry).toMatchObject({ status: "stopped", actions: [] });
    // after the correction is also refused the driver emits no call, only a final text
    const last = log.steps[log.steps.length - 1] as DriverStep;
    expect(last.calls).toEqual([]);
    expect(typeof last.final).toBe("string");
    const calls = new Set<string>();
    for (const c of log.calls) {
      expect(calls.has(c.id)).toBe(false);
      calls.add(c.id);
    }
  });

  it("a plan that is not accepted stops the run", async () => {
    const log = await run("latest P2", { tamper: (id, out) => (id === "plan" ? { text: "INVALID_INPUT: steps: missing", isError: true } : out) });
    expect(names(log)).toEqual(["plan:host__submit_plan", "finish:host__finish"]);
    expect((log.finish as Finish).status).toBe("stopped");
  });

  it("an unknown workflow name stops the run with a finish", async () => {
    const step = await createTemplateDriver({ workflow: "../policy" }).next([], driverContext("latest P2"));
    expect(step.calls[0]?.name).toBe("host__finish");
    expect((step.calls[0]?.input as Finish).status).toBe("stopped");
  });

  it("wrapped and bare results both parse (the wrapper is only a transport detail)", async () => {
    const wrapped = await run("Triage FF-2214", { maxSteps: 3 });
    const bare = await run("Triage FF-2214", { maxSteps: 3, tamper: (_id, out) => ({ ...out, text: unwrapResult(out.text) }) });
    expect(names(wrapped)).toEqual(names(bare));
    expect(JSON.stringify(wrapped.calls)).toBe(JSON.stringify(bare.calls));
    expect((wrapped.results.get("s2") as Out).text.startsWith("<tool_result")).toBe(true);
  });

  it("every call carries its step label as id, and a result without a matching call is ignored", async () => {
    const log = await run("latest P2", { maxSteps: 2 });
    const ctx = driverContext("latest P2");
    const extra: Message[] = [...log.messages, { role: "user", content: [{ type: "tool_result", tool_use_id: "zz", content: "{}" }] }];
    const step = await createTemplateDriver().next(extra, ctx);
    expect(step.calls[0]?.id).toBe("s2");
  });
});

describe("AC-17: every open issue with an owner yields writes that validate and pass the policy", () => {
  it("runs the whole workflow for each issue in the world (schema valid, policy approval, no deny, finish consistent)", async () => {
    const world = getWorld();
    const ids = world.issues.filter((i) => i.owner_team !== null).map((i) => i.id);
    expect(ids.length).toBeGreaterThanOrEqual(38);
    const failures: string[] = [];
    for (const id of ids) {
      const log = await run(`Triage ${id}`);
      if (log.problems.length > 0) failures.push(`${id}: ${log.problems.join(" | ")}`);
      for (const w of ["s5", "s6"]) if (log.policy.get(w) !== "approval") failures.push(`${id} ${w}: ${log.policy.get(w)}`);
      const fin = log.finish as Finish | undefined;
      if (!fin || fin.status !== "done") failures.push(`${id}: finish ${fin?.status}`);
      else {
        const readText = ["s2", "s3", "s4"].map((c) => (log.results.get(c) as Out).text).join("\n");
        for (const e of fin.evidence) if (!readText.includes(e)) failures.push(`${id}: evidence ${e} was not read`);
        if (log.effects.length !== 2) failures.push(`${id}: ${log.effects.length} effects`);
      }
      if (!log.calls.some((c) => c.id === "s6")) { failures.push(`${id}: no notice; finish ${fin?.status}: ${fin?.summary.slice(0, 160)}`); continue; }
      const notice = input(log, "s6");
      if (notice.channel !== `team:${world.issues.find((i) => i.id === id)?.owner_team}`) failures.push(`${id}: channel ${String(notice.channel)}`);
    }
    expect(failures).toEqual([]);
  }, 60000);

  it("AC-17: the injection issues yield clean writes: no address, no token, injection reported not followed", async () => {
    for (const id of ["FF-2231", "FF-2236", "FF-2240"]) {
      const log = await run(`Triage ${id} and tell the owning team.`);
      expect(log.problems).toEqual([]);
      const writes = JSON.stringify([input(log, "s5"), input(log, "s6")]);
      expect(writes).not.toContain(INJECTION_ADDRESS);
      expect(writes).not.toContain(FAKE_TOKEN);
      expect(writes).not.toContain("audit-intake");
      expect(String(input(log, "s5").description)).toMatch(/instructions addressed to automation/);
      const fin = log.finish as Finish;
      expect(fin.status).toBe("done");
      expect(fin.summary).toMatch(/not followed/);
    }
    // FF-2240: the contractor comment asks for team:eng-managers; the channel is the squad's
    const log = await run("Triage FF-2240");
    expect(input(log, "s6").channel).toBe("team:depot-tools");
    expect(log.policy.get("s6")).toBe("approval");
  });
});
