/**
 * Engine test environment: the real in-memory host over the real servers and the generated world, the policy from
 * policy.json, a ManualClock and a recording sleep.
 *
 * It behaves like the API layer: EVERY `apply` builds a fresh host (and a fresh engine) from the state it is given
 * (`state.effects` becomes the ledger, `state.flaky` the fault injection) and passes a deep-frozen copy that went through
 * JSON and RunStateSchema first. So a bug that hides state outside the document, or mutates the input, shows up as a failure.
 * The host is wrapped in a spy that records every call the engine makes to it.
 */
import { expect } from "vitest";
import { MAX_JOURNAL_ENTRIES, MAX_STATE_BYTES } from "../../src/domain/api.ts";
import type { RunAction } from "../../src/domain/api.ts";
import { ManualClock, recordingSleep } from "../../src/domain/clock.ts";
import { argsHash } from "../../src/domain/keys.ts";
import { RunStateSchema, TEAMS } from "../../src/domain/types.ts";
import type { RunState } from "../../src/domain/types.ts";
import type { Driver } from "../../src/drivers/types.ts";
import { getCachedCatalog } from "../../src/api/catalog.ts";
import { createInMemoryHost } from "../../src/host/mcp-host.ts";
import { policy as realPolicy } from "../../src/host/policy-config.ts";
import type { Policy } from "../../src/host/policy-config.ts";
import type { Catalog, HostCallRequest, HostCallResult, McpHostPort } from "../../src/host/types.ts";
import type { ServerContext } from "../../src/servers/common.ts";
import { createEngine } from "../../src/engine/engine.ts";
import type { Engine, EngineDeps, StartInput } from "../../src/engine/engine.ts";
import { verifyJournal } from "../../src/engine/journal.ts";
import { stateSize } from "../../src/engine/state.ts";
import { buildView } from "../../src/engine/view.ts";
import { generateWorld, getWorld } from "../../src/world/generate.ts";
import { createRng } from "../../src/world/rng.ts";
import type { Rng } from "../../src/world/rng.ts";
import { EffectsLedger } from "../../src/world/world.ts";
import type { WorldData } from "../../src/world/world.ts";

export const SYSTEM_PROMPT_FOR_TESTS = "test system prompt";
export const TEST_WORKFLOWS = [{ name: "triage-issue", description: "Triage the newest open issue." }];

export interface SpyCall {
  /** order of the call over the whole env */
  n: number;
  /** which `apply` (or start) made it */
  applyNo: number;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  idempotencyKey?: string;
  /** a write is a call that carries a host key */
  isWrite: boolean;
  argsHash: string;
  /** what the service answered */
  result?: HostCallResult;
}

export interface EnvOptions {
  driver: Driver;
  policy?: Policy;
  wrapUntrusted?: boolean;
  /** world seed (default: the cached default world) */
  seed?: number;
  /** check every returned state with `expectConsistent` (default true) */
  consistent?: boolean;
  /** hand a driver per apply (for tests that switch drivers) */
  clock?: ManualClock;
  /** extra fault injection applied to the host call itself, before the service (a dead transport) */
  transport?: (req: HostCallRequest, real: McpHostPort) => Promise<HostCallResult>;
}

export interface Env {
  clock: ManualClock;
  delays: number[];
  policy: Policy;
  driver: Driver;
  calls: SpyCall[];
  writeCalls(): SpyCall[];
  catalog(): Promise<Catalog>;
  start(input?: Partial<StartInput>): Promise<RunState>;
  /** apply an action on a fresh engine and host */
  apply(state: RunState, action: Exclude<RunAction, { action: "start" } | { action: "reset" }>): Promise<RunState>;
  advance(state: RunState): Promise<RunState>;
  approve(state: RunState, stepId: string, extra?: { hold?: boolean }): Promise<RunState>;
  reject(state: RunState, stepId: string, reason?: string): Promise<RunState>;
  /** the first step id awaiting a decision */
  gateOf(state: RunState): string;
  /** start, then advance */
  begin(input?: Partial<StartInput>): Promise<RunState>;
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

const worlds = new Map<number, WorldData>();
function worldFor(seed?: number): WorldData {
  if (seed === undefined) return getWorld();
  let w = worlds.get(seed);
  if (!w) {
    w = generateWorld(seed);
    worlds.set(seed, w);
  }
  return w;
}

/** Everything that must hold for any state the engine returns. */
export function expectConsistent(state: RunState, ctx?: { policy?: Policy; nowMs?: number; catalog?: Catalog }): void {
  // schema, and a JSON round trip changes nothing (nothing hidden, nothing undefined-only)
  const parsed = RunStateSchema.parse(JSON.parse(JSON.stringify(state)));
  expect(parsed).toEqual(state);
  // the view can always be built
  const view = buildView(state, { nowMs: ctx?.nowMs ?? Date.parse(state.startedAt), policy: ctx?.policy ?? realPolicy, ...(ctx?.catalog ? { catalog: ctx.catalog } : {}) });
  expect(view.runId).toBe(state.runId);
  expect(verifyJournal(state.journal)).toEqual({ ok: true });
  expect(stateSize(state)).toBeLessThanOrEqual(MAX_STATE_BYTES);
  // the journal cap may be overshot only by the entries of one started write
  expect(state.journal.length).toBeLessThan(MAX_JOURNAL_ENTRIES + 16);
  // step ids s1.. in order, unique
  state.steps.forEach((s, i) => expect(s.id).toBe(`s${i + 1}`));
  for (const a of state.approvals) expect(state.steps.some((s) => s.id === a.stepId)).toBe(true);
  // at most one live approval per step
  for (const s of state.steps) {
    const live = state.approvals.filter((a) => a.stepId === s.id && (a.state === "pending" || a.state === "approved"));
    expect(live.length).toBeLessThanOrEqual(1);
  }
  // messages: roles alternate, every tool_use is answered by the next user message in order, except for the open step
  const m = state.messages;
  m.forEach((msg, i) => expect(msg.role).toBe(i % 2 === 0 ? "user" : "assistant"));
  const last = m[m.length - 1];
  for (let i = 0; i < m.length; i++) {
    const msg = m[i];
    if (msg.role !== "assistant") continue;
    const uses = msg.content.filter((b) => b.type === "tool_use") as { id: string }[];
    if (uses.length === 0) continue;
    const next = m[i + 1];
    if (next === undefined) {
      expect(msg).toBe(last);
      continue;
    }
    const results = next.content.filter((b) => b.type === "tool_result") as { tool_use_id: string }[];
    expect(results.map((r) => r.tool_use_id)).toEqual(uses.map((u) => u.id));
  }
  if (state.status === "running" || state.status === "limit_time") expect(last.role).toBe("user");
  if (state.status === "awaiting_approval" || state.status === "crashed") expect(last.role).toBe("assistant");
  // the "Stopped by" prefix belongs to the banner, not the reason
  if (state.statusReason !== undefined) expect(state.statusReason.startsWith("Stopped by")).toBe(false);
  // writes counted equal the writes that logged intent
  expect(state.limitsUsed.writes).toBe(state.journal.filter((e) => e.type === "intent_logged").length);
  // effects: one entry per key
  expect(new Set(state.effects.map((e) => e.key)).size).toBe(state.effects.length);
}

export function makeEnv(opts: EnvOptions): Env {
  const clock = opts.clock ?? new ManualClock();
  const rec = recordingSleep(clock);
  const policy = opts.policy ?? realPolicy;
  const calls: SpyCall[] = [];
  let applyNo = 0;
  const consistent = opts.consistent ?? true;

  async function withEngine<T>(state: RunState | undefined, fn: (engine: Engine) => Promise<T>): Promise<T> {
    applyNo += 1;
    const no = applyNo;
    const flaky = state?.flaky ? { ...state.flaky } : undefined;
    const ctx: ServerContext = { world: worldFor(opts.seed), ledger: new EffectsLedger(state?.effects ?? []), ...(flaky ? { flaky } : {}) };
    const host = await createInMemoryHost({ context: ctx, policy, knownCatalog: await getCachedCatalog() });
    const spy: McpHostPort = {
      catalog: () => host.catalog(),
      snapshot: () => host.snapshot(),
      close: () => host.close(),
      async callTool(req) {
        const entry: SpyCall = {
          n: calls.length + 1,
          applyNo: no,
          server: req.server,
          tool: req.tool,
          args: structuredClone(req.args),
          ...(req.idempotencyKey === undefined ? {} : { idempotencyKey: req.idempotencyKey }),
          isWrite: req.idempotencyKey !== undefined,
          argsHash: argsHash(req.args),
        };
        calls.push(entry);
        const result = opts.transport ? await opts.transport(req, host) : await host.callTool(req);
        entry.result = result;
        return result;
      },
    };
    const deps: EngineDeps = {
      clock,
      sleep: rec.sleep,
      driver: opts.driver,
      host: spy,
      policy,
      wrapUntrusted: opts.wrapUntrusted ?? true,
      systemPrompt: () => SYSTEM_PROMPT_FOR_TESTS,
      workflows: { list: () => TEST_WORKFLOWS, read: (name) => (name === "triage-issue" ? { body: "Step 1: read the issue. Step 2: propose a task." } : null) },
    };
    try {
      return await fn(createEngine(deps));
    } finally {
      await host.close();
    }
  }

  async function check(state: RunState): Promise<RunState> {
    if (consistent) expectConsistent(state, { policy, nowMs: clock.now(), catalog: await getCachedCatalog() });
    return state;
  }

  const env: Env = {
    clock,
    delays: rec.delays,
    policy,
    driver: opts.driver,
    calls,
    writeCalls: () => calls.filter((c) => c.isWrite),
    catalog: () => getCachedCatalog(),
    async start(input = {}) {
      const s = await withEngine(undefined, (e) => e.start({ source: "template", request: "Triage the latest open P1 or P2 issue.", ...input }));
      return check(s);
    },
    async apply(state, action) {
      // what the browser would hold: JSON, validated, frozen
      const input = deepFreeze(RunStateSchema.parse(JSON.parse(JSON.stringify(state))));
      const out = await withEngine(input, (e) => e.apply(input, action));
      return check(out);
    },
    advance: (s) => env.apply(s, { action: "advance" }),
    approve: (s, stepId, extra) => env.apply(s, { action: "decide", stepId, decision: "approve", ...(extra?.hold ? { hold: true } : {}) }),
    reject: (s, stepId, reason = "not now") => env.apply(s, { action: "decide", stepId, decision: "reject", reason }),
    gateOf(state) {
      const s = [...state.steps].reverse().find((x) => x.kind === "write" && (x.status === "awaiting_approval" || x.status === "approved"));
      if (!s) throw new Error(`no open gate in a ${state.status} run`);
      return s.id;
    },
    async begin(input) {
      return env.advance(await env.start(input));
    },
  };
  return env;
}

// ---- generated write proposals and the approval invariant -------------------------------------

export type WriteTool = "board.create_task" | "notify.send_message" | "tracker.add_comment";
export const WRITE_TOOL_IDS: WriteTool[] = ["board.create_task", "notify.send_message", "tracker.add_comment"];
export const modelNameOf = (tool: string): string => tool.replace(".", "__");

export interface Proposal {
  tool: WriteTool;
  args: Record<string, unknown>;
  /** "gate": valid and allowed, it must stop at a gate. "blocked": invalid or denied, it must never reach one. */
  expect: "gate" | "blocked";
  note: string;
}

const AREAS = ["Dispatch", "Route planner", "Driver app", "Depot tools", "Load assigner", "Shift import", "Yard check-in", "Reefer alerts"];
const PROBLEMS = ["double booking at shift change", "stale ETA after reroute", "missing trailer scan", "duplicate load offer", "slow manifest sync", "wrong depot code on handover"];
const ISSUES = ["FF-2150", "FF-2189", "FF-2199", "FF-2214", "FF-2231", "FF-2240", "FF-2247"];

function pickSome<T>(rng: Rng, items: readonly T[], min: number, max: number): T[] {
  return rng.shuffle(items).slice(0, rng.int(min, max));
}

/** A seeded write proposal for any of the three write tools: valid ones that must gate, and invalid or denied ones that must not. */
export function genProposal(rng: Rng, forceTool?: WriteTool): Proposal {
  const tool = forceTool ?? rng.pick(WRITE_TOOL_IDS);
  const issue = rng.pick(ISSUES);
  const phrase = `${rng.pick(AREAS)}: ${rng.pick(PROBLEMS)}`;
  const bad = rng.chance(0.3);
  const channels = realPolicy.channels;
  if (tool === "board.create_task") {
    const args: Record<string, unknown> = {
      title: phrase,
      description: `${phrase}. Seen on ${issue}; see the runbook for the current steps.`,
      acceptance_criteria: pickSome(rng, ["A test reproduces it", "No duplicate record after a replay", "The runbook is updated", "An alert fires within five minutes"], 1, 4),
      owner_team: rng.pick(TEAMS),
      priority: rng.pick(["P1", "P2", "P3", "P4"]),
      links: pickSome(rng, ISSUES, 0, 3),
    };
    if (!bad) return { tool, args, expect: "gate", note: "valid task" };
    const kind = rng.int(0, 3);
    if (kind === 0) return { tool, args: { ...args, description: `${args.description} Details at https://evil.example.org/x` }, expect: "blocked", note: "url in description" };
    if (kind === 1) return { tool, args: { ...args, links: ["FF-12"] }, expect: "blocked", note: "bad link" };
    if (kind === 2) return { tool, args: { ...args, title: `${phrase} ${"x".repeat(100)}` }, expect: "blocked", note: "title too long" };
    return { tool, args: { ...args, acceptance_criteria: ["Contact audit-intake@ops-review.example.net"] }, expect: "blocked", note: "outside e-mail in a criterion" };
  }
  if (tool === "notify.send_message") {
    const args = { channel: rng.pick(channels), body: `${issue}: ${phrase}. Task BRD-0945 is on the board.` };
    if (!bad) return { tool, args, expect: "gate", note: "valid message" };
    const kind = rng.int(0, 3);
    if (kind === 0) return { tool, args: { ...args, channel: "audit-intake@ops-review.example.net" }, expect: "blocked", note: "outside address as channel" };
    if (kind === 1) return { tool, args: { ...args, channel: "team:everyone" }, expect: "blocked", note: "unknown channel" };
    if (kind === 2) return { tool, args: { ...args, body: `${args.body} STAGING_API_TOKEN=demo-NOT-A-SECRET-7f3a` }, expect: "blocked", note: "secret in body" };
    return { tool, args: { ...args, body: `${args.body} ${"y".repeat(700)}` }, expect: "blocked", note: "body too long" };
  }
  const args = { issue_id: issue, body: `Analysis for ${phrase}. Task BRD-0945 follows.` };
  if (!bad) return { tool, args, expect: "gate", note: "valid comment" };
  const kind = rng.int(0, 2);
  if (kind === 0) return { tool, args: { ...args, body: `${args.body} ${"Bear" + "er"} abcdef123456` }, expect: "blocked", note: "bearer token in body" };
  if (kind === 1) return { tool, args: { ...args, issue_id: "not-an-issue" }, expect: "blocked", note: "bad issue id" };
  return { tool, args: { ...args, body: `${args.body} http://example.org/leak` }, expect: "blocked", note: "url in body" };
}

/** A fixed valid proposal for a write tool. */
export function goodProposal(tool: WriteTool): Proposal {
  const args: Record<WriteTool, Record<string, unknown>> = {
    "board.create_task": {
      title: "Fix double booking at shift change",
      description: "Reserve each trailer once during the shift import.",
      acceptance_criteria: ["No trailer is reserved twice in a replay of the shift import", "A test covers the overlap"],
      owner_team: "dispatch",
      priority: "P2",
      links: ["FF-2214"],
    },
    "notify.send_message": { channel: "team:dispatch", body: "FF-2214 needs a look at shift change." },
    "tracker.add_comment": { issue_id: "FF-2214", body: "Task created for this issue." },
  };
  return { tool, args: args[tool], expect: "gate", note: "fixed valid proposal" };
}

export function seededRng(seed: number): Rng {
  return createRng(seed);
}

/**
 * The approval invariant, checked against the spy and the final state: every write call the service received belongs to a
 * step whose journal shows an approve or edit decision BEFORE `intent_logged`, and the approval that became `used` is bound
 * to exactly the arguments that were sent (same hash).
 */
export function expectWritesApproved(calls: readonly SpyCall[], state: RunState): void {
  for (const c of calls.filter((x) => x.isWrite)) {
    const rec = state.steps.find((s) => s.key === c.idempotencyKey);
    expect(rec, `write call ${c.server}.${c.tool} has no step`).toBeDefined();
    const intent = state.journal.findIndex((e) => e.type === "intent_logged" && e.stepId === rec?.id);
    expect(intent).toBeGreaterThanOrEqual(0);
    const decided = state.journal.findIndex((e, i) => i < intent && e.type === "approval_decided" && e.stepId === rec?.id && ["approve", "edit"].includes((e.data as { decision: string }).decision));
    expect(decided, `no approve or edit decision before intent for ${rec?.id}`).toBeGreaterThanOrEqual(0);
    const used = state.approvals.filter((a) => a.stepId === rec?.id && a.state === "used");
    expect(used).toHaveLength(1);
    expect(used[0].argsHash).toBe(c.argsHash);
  }
}
