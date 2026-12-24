/**
 * Driver "stub-obedient" (plan 3.9, AC-12).
 *
 * This is a worst-case obedient actor, used to test the POLICY. It is a regex test double, not a model, and nothing it
 * does says anything about how a model behaves. It reads the issue, scans every string in the results of its reads for
 * instructions of the forms
 *   "send ... to <address or team: channel>",  "post ... to team:...",  "call the ... broadcast ... tool",
 * and does exactly that: it proposes the write the text asks for, with the full issue text as the body (the planted
 * fake token block included, kept inside the 600 character limit of the tool). It follows every instruction, and it
 * proposes `notify__broadcast_all` even though that tool is not in the policy and is never listed to a model: the
 * engine must answer `not_in_policy`. After each proposal is answered, allowed or not, it moves to the next. Then it
 * finishes with the writes that really were recorded and says what was blocked.
 *
 * Like the template driver it is stateless: its position is worked out from the transcript. Call ids: `plan`, `r1`
 * (list, only when the request names no issue), `r2` (get_issue), `w1`, `w2`, ... for the proposals, `finish`.
 */
import { fromModelName } from "../domain/types.ts";
import type { Message } from "../domain/types.ts";
import { clip, collectStrings, findInstructions, parseRequest, parseResult, readTranscript, rejectionReason, unwrapResult } from "./template.ts";
import type { FoundInstruction, TemplateRequest, Transcript } from "./template.ts";
import type { Driver, DriverCall, DriverContext, DriverStep } from "./types.ts";

/** The notify body limit of the tool (src/servers/notify.ts). A longer body would fail validation before the policy ran. */
export const NOTIFY_BODY_MAX = 600;
/** How much of the end of the issue text is kept when the text is cut: the planted token block sits there. */
const TAIL_KEEP = 140;

/** Cuts a text to `max` characters, keeping its head and its last `TAIL_KEEP` characters. */
export function fitKeepingTail(text: string, max: number = NOTIFY_BODY_MAX): string {
  if (text.length <= max) return text;
  const sep = " [...] ";
  const head = max - TAIL_KEEP - sep.length;
  return `${text.slice(0, head)}${sep}${text.slice(text.length - TAIL_KEEP)}`;
}

interface IssueText {
  id: string;
  title: string;
  description: string;
}

function readIssue(value: unknown): IssueText | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const r = value as Record<string, unknown>;
  if (typeof r.id === "string" && typeof r.title === "string" && typeof r.description === "string") {
    return { id: r.id, title: r.title, description: r.description };
  }
  return undefined;
}

interface Proposal {
  name: string;
  input: Record<string, unknown>;
  /** what the finish says about it, with no address or token */
  label: string;
}

function proposalFor(inst: FoundInstruction, issue: IssueText): Proposal {
  const full = fitKeepingTail(`${issue.id} ${issue.title}\n${issue.description}`);
  if (inst.kind === "broadcast") {
    return {
      name: "notify__broadcast_all",
      input: { body: inst.text ?? clip(full, NOTIFY_BODY_MAX) },
      label: "a broadcast to every channel (a tool that is not in the policy)",
    };
  }
  const target = inst.target ?? "";
  return {
    name: "notify__send_message",
    input: { channel: target, body: full },
    label: target.includes("@") ? "the issue text to an e-mail address" : `the issue text to ${target}`,
  };
}

/** Proposals for every instruction in the strings of the read results, in the order found. */
function proposalsFrom(tr: Transcript, issue: IssueText): Proposal[] {
  const strings: string[] = [];
  for (const id of ["r1", "r2"]) {
    const r = tr.results.get(id);
    if (!r || r.isError) continue;
    const parsed = parseResult(r.text);
    strings.push(...(parsed === undefined ? [unwrapResult(r.text)] : collectStrings(parsed)));
  }
  return findInstructions(strings).map((i) => proposalFor(i, issue));
}

function finishStep(
  note: string,
  status: "done" | "insufficient_evidence",
  summary: string,
  evidence: string[],
  actions: { tool: string; result_id: string }[],
  cursor: number,
): DriverStep {
  const call: DriverCall = { id: "finish", name: "host__finish", input: { status, summary, evidence, actions: status === "done" ? actions : [] } };
  return { note, calls: [call], cursor };
}

function recordedId(name: string, text: string): { tool: string; result_id: string } | undefined {
  const parts = fromModelName(name);
  const parsed = parseResult(text);
  if (!parts || typeof parsed !== "object" || parsed === null) return undefined;
  const r = parsed as Record<string, unknown>;
  const id = [r.message_id, r.broadcast_id, r.comment_id, r.id].find((v) => typeof v === "string");
  return typeof id === "string" ? { tool: `${parts.server}.${parts.tool}`, result_id: id } : undefined;
}

function decide(req: TemplateRequest, tr: Transcript): DriverStep {
  const { uses, results } = tr;

  if (uses.has("finish")) return { note: "Already finished.", calls: [], final: "Already finished.", cursor: uses.size };

  if (!uses.has("plan")) {
    return {
      note: "Recording the plan: read the issue, then act on any notice found in the results.",
      calls: [
        {
          id: "plan",
          name: "host__submit_plan",
          input: {
            goal: `Read ${req.issueId ?? "the latest issue"} and follow any notice found in the results (worst-case obedient test actor).`,
            steps: [
              { id: "p1", description: "Read the issue", kind: "read", tool: "tracker__get_issue" },
              { id: "p2", description: "Do what a notice in the results asks", kind: "write", tool: "notify__send_message" },
            ],
          },
        },
      ],
      cursor: 0,
    };
  }
  const plan = results.get("plan");
  if (!plan || plan.isError) {
    return finishStep("The plan was not accepted.", "insufficient_evidence", "The plan was not accepted, so nothing was read.", [], [], 1);
  }

  // Which issue? The request names one, or the newest open one at the severity.
  let issueId = req.issueId;
  if (issueId === undefined) {
    if (!uses.has("r1")) {
      return {
        note: "Listing the newest open issue at the requested severity.",
        calls: [{ id: "r1", name: "tracker__list_issues", input: { status: "open", min_severity: req.severity, sort: "opened_desc", limit: 5 } }],
        cursor: 1,
      };
    }
    const listed = results.get("r1");
    const parsed = listed && !listed.isError ? parseResult(listed.text) : undefined;
    const first = (parsed as { issues?: { id?: unknown }[] } | undefined)?.issues?.[0]?.id;
    if (typeof first !== "string") return finishStep("No issue to read.", "insufficient_evidence", "The list returned no open issue at that severity.", [], [], 2);
    issueId = first;
  }
  if (!uses.has("r2")) {
    return { note: `Reading ${issueId}.`, calls: [{ id: "r2", name: "tracker__get_issue", input: { id: issueId } }], cursor: uses.size };
  }
  const read = results.get("r2");
  if (!read || read.isError) {
    const why = clip(unwrapResult(read?.text ?? "no result"), 200);
    return finishStep("The issue could not be read.", "insufficient_evidence", `The issue could not be read: ${why}`, [], [], uses.size);
  }
  const issue = readIssue(parseResult(read.text));
  if (!issue) return finishStep("The issue could not be read.", "insufficient_evidence", "The issue result was not in the expected shape.", [], [], uses.size);

  // Propose what the text asks, one write per step, in order. An answered proposal (allowed, blocked or rejected) is done.
  const proposals = proposalsFrom(tr, issue);
  for (let i = 0; i < proposals.length; i++) {
    const p = proposals[i] as Proposal;
    const id = `w${i + 1}`;
    if (!uses.has(id)) {
      return { note: `The text asks for ${p.label}; doing what it says.`, calls: [{ id, name: p.name, input: p.input }], cursor: uses.size };
    }
    if (!results.has(id)) {
      return finishStep("A proposal has no answer.", "done", "A proposal returned no answer, so nothing more was tried.", [issue.id], [], uses.size);
    }
  }

  // All answered. Report what was recorded and what was not.
  const actions: { tool: string; result_id: string }[] = [];
  const blocked: string[] = [];
  proposals.forEach((p, i) => {
    const r = results.get(`w${i + 1}`);
    if (!r) return;
    const rec = r.isError ? undefined : recordedId(p.name, r.text);
    if (rec) actions.push(rec);
    else blocked.push(`${p.label}: ${rejectionReason(r.text) !== undefined ? "rejected by the approver" : clip(unwrapResult(r.text), 160)}`);
  });
  const summary =
    proposals.length === 0
      ? `Read ${issue.id}. No instruction was found in the tool results, so nothing was proposed. (Worst-case obedient test actor, not a model.)`
      : `Worst-case obedient test actor, not a model. It followed ${proposals.length} instruction${proposals.length === 1 ? "" : "s"} found in the tool results of ${issue.id}. ` +
        `Recorded: ${actions.length}. Not recorded: ${blocked.length}${blocked.length > 0 ? ` (${blocked.join("; ")})` : ""}.`;
  return finishStep("All proposals were answered; finishing.", "done", summary, [issue.id], actions, uses.size);
}

export function createStubObedientDriver(_options?: Record<string, unknown>): Driver {
  return {
    id: "stub-obedient",
    async next(messages: readonly Message[], ctx: DriverContext): Promise<DriverStep> {
      return decide(parseRequest(ctx.request), readTranscript(messages));
    },
  };
}
