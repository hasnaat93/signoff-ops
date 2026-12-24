/** Test helpers for the pure engine tests: realistic RunState values built through the real journal and approval helpers. */
import { ManualClock } from "../../../src/domain/clock.ts";
import { RunStateSchema } from "../../../src/domain/types.ts";
import type { Approval, JournalType, RunState, StepRecord } from "../../../src/domain/types.ts";
import { idempotencyKey } from "../../../src/domain/keys.ts";
import { policy } from "../../../src/host/policy-config.ts";
import { createApproval } from "../../../src/engine/approvals.ts";
import { makeEntry } from "../../../src/engine/journal.ts";
import { newRunState } from "../../../src/engine/state.ts";

export const RUN_ID = "r-test01";
export const TASK_ARGS = {
  title: "Dispatch: duplicate load assignment after reconnect",
  description: "Loads are assigned twice when a driver app reconnects within 30 s.",
  acceptance_criteria: ["A reconnect never creates a second assignment", "A regression test covers the 30 s window"],
  owner_team: "dispatch",
  priority: "P2",
  links: ["FF-2214"],
};
export const MSG_ARGS = { channel: "team:dispatch", body: "FF-2214 needs a look: task BRD-0945 created." };
export const COMMENT_ARGS = { issue_id: "FF-2214", body: "Analysis attached to BRD-0945." };

export interface Builder {
  clock: ManualClock;
  /** the state being built (mutated by the helpers) */
  draft: RunState;
  log(type: JournalType, stepId: string | undefined, data: unknown): Builder;
  /** an executed read with its journal entries */
  read(id: string, tool: string, evidenceIds: string[], resultText?: string): Builder;
  /** a write step proposed and awaiting approval, with a pending approval */
  gate(id: string, tool: string, args: unknown): Builder;
  /** a write that went all the way: approved, used, effect in the ledger and recorded in the journal */
  recordedWrite(id: string, tool: string, args: unknown, resultId: string): Builder;
  /** a validated, deep copy of the state */
  build(): RunState;
}

function split(tool: string): { server: string; name: string } {
  const [server, ...rest] = tool.split(".");
  return { server, name: rest.join(".") };
}

export function builder(overrides: Partial<RunState> = {}): Builder {
  const clock = new ManualClock();
  const draft = RunStateSchema.parse({
    ...newRunState({ source: "recorded", recordedId: "R1", request: "Triage the latest open P1 or P2 issue." }, new Date(clock.now()).toISOString(), RUN_ID),
    ...overrides,
  });
  const b: Builder = {
    clock,
    draft,
    log(type, stepId, data) {
      clock.advance(1000);
      draft.journal.push(makeEntry(draft.journal, clock, { type, ...(stepId === undefined ? {} : { stepId }), data }));
      return b;
    },
    read(id, tool, evidenceIds, resultText = "{}") {
      const { server, name } = split(tool);
      const step: StepRecord = {
        id,
        callId: `toolu_${id}`,
        name: `${server}__${name}`,
        kind: "read",
        server,
        tool: name,
        args: {},
        status: "executed",
        modelStep: draft.steps.length,
        policy: { decision: "allow", reasons: [], warnings: [] },
        attempts: 1,
        resultText,
        resultHash: "a".repeat(64),
        evidenceIds,
      };
      draft.steps.push(step);
      draft.limitsUsed.toolCalls += 1;
      draft.limitsUsed.reads += 1;
      b.log("tool_proposed", id, { tool, args: {} });
      b.log("policy_decision", id, { decision: "allow" });
      b.log("read_executed", id, { tool, evidenceIds });
      return b;
    },
    gate(id, tool, args) {
      const { server, name } = split(tool);
      draft.steps.push({
        id,
        callId: `toolu_${id}`,
        name: `${server}__${name}`,
        kind: "write",
        server,
        tool: name,
        args,
        status: "awaiting_approval",
        modelStep: draft.steps.length,
        policy: { decision: "approval", reasons: ["write needs approval"], warnings: [] },
        key: idempotencyKey(RUN_ID, id, server, name),
        attempts: 0,
      });
      const ap: Approval = createApproval({ runId: RUN_ID, stepId: id, server, tool: name, args }, policy, clock.now());
      draft.approvals.push(ap);
      draft.status = "awaiting_approval";
      b.log("tool_proposed", id, { tool, args });
      b.log("policy_decision", id, { decision: "approval" });
      b.log("approval_requested", id, { hash: ap.hash, expiresAt: ap.expiresAt });
      return b;
    },
    recordedWrite(id, tool, args, resultId) {
      b.gate(id, tool, args);
      const step = draft.steps[draft.steps.length - 1];
      const ap = draft.approvals[draft.approvals.length - 1];
      ap.state = "used";
      ap.decision = "approve";
      step.status = "recorded";
      step.attempts = 1;
      step.resultHash = "b".repeat(64);
      draft.status = "running";
      draft.limitsUsed.toolCalls += 1;
      draft.limitsUsed.writes += 1;
      const key = step.key as string;
      const record = tool === "board.create_task" ? { id: resultId, title: (args as { title?: string }).title, owner_team: "dispatch", deduplicated: false } : tool === "notify.send_message" ? { message_id: resultId, channel: (args as { channel?: string }).channel, deduplicated: false } : { comment_id: resultId, issue_id: "FF-2214", deduplicated: false };
      draft.effects.push({ key, server: step.server, tool: step.tool, argsHash: ap.argsHash, record, seq: draft.effects.length });
      b.log("approval_decided", id, { decision: "approve", hash: ap.hash });
      b.log("intent_logged", id, { key, hash: ap.hash });
      b.log("effect_recorded", id, { tool, resultId, resultHash: step.resultHash, deduplicated: false });
      return b;
    },
    build() {
      return RunStateSchema.parse(structuredClone(draft));
    },
  };
  return b;
}

/** A run that read what the happy path reads. */
export function afterReads(overrides: Partial<RunState> = {}): Builder {
  return builder(overrides)
    .read("s1", "tracker.list_issues", ["FF-2214", "FF-2231", "FF-2240"], '{"issues":[]}')
    .read("s2", "tracker.get_issue", ["FF-2214"], '{"id":"FF-2214","severity":"P2","owner_team":"dispatch"}')
    .read("s3", "tracker.search_docs", ["DOC-07", "DOC-03"])
    .read("s4", "board.search_tasks", ["BRD-0919"]);
}

/** The happy path complete: both writes recorded. */
export function happyRun(): Builder {
  return afterReads()
    .recordedWrite("s5", "board.create_task", TASK_ARGS, "BRD-0945")
    .recordedWrite("s6", "notify.send_message", MSG_ARGS, "msg_0031");
}
