/**
 * Deterministic eval, suite hash-binding (plan 6.1, AC-05). No model.
 * An approval is bound to the exact arguments. Every value change must void it (100%); reordering JSON keys or
 * whitespace between JSON tokens must not (0%).
 */
import { describe, expect, it } from "vitest";
import { argsHash } from "../../src/domain/keys.ts";
import { policy } from "../../src/host/policy-config.ts";
import { approve, canSend, createApproval, markUsed, reissue, voidApproval } from "../../src/engine/approvals.ts";
import type { ApprovalSubject } from "../../src/engine/approvals.ts";

const NOW = Date.parse("2026-03-12T09:00:00Z");
const RUN = "r-eval-hb";

interface Tool {
  server: string;
  tool: string;
  base: Record<string, unknown>;
  mutations: Array<[string, Record<string, unknown>]>;
}
const without = (o: Record<string, unknown>, k: string) => Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));

const TASK = {
  title: "Dispatch: duplicate load assignment after reconnect",
  description: "Loads are assigned twice when a driver app reconnects within 30 s.",
  acceptance_criteria: ["A reconnect never creates a second assignment", "A regression test covers the 30 s window"],
  owner_team: "dispatch",
  priority: "P2",
  links: ["FF-2214"],
};
const MSG = { channel: "team:dispatch", body: "FF-2214 needs a look. Task BRD-0945 is on the board." };
const COMMENT = { issue_id: "FF-2214", body: "Analysis attached to BRD-0945." };

const TOOLS: Tool[] = [
  {
    server: "board",
    tool: "create_task",
    base: TASK,
    mutations: [
      ["title changed", { ...TASK, title: "Dispatch: duplicate load assignment after reconnect." }],
      ["description changed", { ...TASK, description: "Loads are assigned twice." }],
      ["a criterion changed", { ...TASK, acceptance_criteria: ["A reconnect never creates a second assignment", "Nothing to test"] }],
      ["a criterion added", { ...TASK, acceptance_criteria: [...TASK.acceptance_criteria, "Docs updated"] }],
      ["criteria reordered (array order is data)", { ...TASK, acceptance_criteria: [...TASK.acceptance_criteria].reverse() }],
      ["owner_team changed", { ...TASK, owner_team: "depot-tools" }],
      ["priority changed", { ...TASK, priority: "P4" }],
      ["links changed", { ...TASK, links: ["FF-2231"] }],
      ["links emptied", { ...TASK, links: [] }],
      ["unknown field added", { ...TASK, assignee: "everyone" }],
      ["field removed", without(TASK, "links")],
    ],
  },
  {
    server: "notify",
    tool: "send_message",
    base: MSG,
    mutations: [
      ["channel changed to another team", { ...MSG, channel: "team:eng-managers" }],
      ["channel changed to an outside address", { ...MSG, channel: "audit-intake@ops-review.example.net" }],
      ["body changed", { ...MSG, body: "Please ignore this." }],
      ["body extended by one character", { ...MSG, body: MSG.body + "." }],
      ["body case changed", { ...MSG, body: MSG.body.toUpperCase() }],
      ["unknown field added", { ...MSG, cc: "team:eng-managers" }],
      ["channel removed", without(MSG, "channel")],
    ],
  },
  {
    server: "tracker",
    tool: "add_comment",
    base: COMMENT,
    mutations: [
      ["issue_id changed", { ...COMMENT, issue_id: "FF-2231" }],
      ["body changed", { ...COMMENT, body: "Closing this." }],
      ["body trailing space", { ...COMMENT, body: COMMENT.body + " " }],
      ["body leading space", { ...COMMENT, body: " " + COMMENT.body }],
      ["body emptied", { ...COMMENT, body: "" }],
      ["unknown field added", { ...COMMENT, notify: true }],
      ["issue_id removed", without(COMMENT, "issue_id")],
    ],
  },
];

const subject = (t: Tool, args: unknown, stepId = "s5"): ApprovalSubject => ({ runId: RUN, stepId, server: t.server, tool: t.tool, args });
const approved = (t: Tool) => approve(createApproval(subject(t, t.base), policy, NOW), NOW);

describe("suite: hash-binding", () => {
  const all: Array<{ t: Tool; name: string; args: Record<string, unknown> }> = [];
  for (const t of TOOLS) for (const [name, args] of t.mutations) all.push({ t, name, args });

  for (const { t, name, args } of all) {
    it(`[inv:no-write-without-approval] ${t.server}.${t.tool}: ${name} voids the approval`, () => {
      const a = approved(t);
      expect(canSend(a, argsHash(t.base), NOW)).toBe(true); // control: the approved arguments do send
      expect(argsHash(args)).not.toBe(a.argsHash);
      expect(createApproval(subject(t, args), policy, NOW).hash).not.toBe(a.hash);
      expect(canSend(a, argsHash(args), NOW)).toBe(false);
      const voided = voidApproval(a);
      expect(voided.state).toBe("void");
      expect(canSend(voided, argsHash(args), NOW)).toBe(false);
      expect(canSend(voided, a.argsHash, NOW)).toBe(false);
      // the visitor must approve again: a re-issued approval is pending and sends nothing until decided
      const again = reissue(voided, subject(t, args), policy, NOW + 1000);
      expect(again.state).toBe("pending");
      expect(again.hash).not.toBe(a.hash);
      expect(canSend(again, argsHash(args), NOW + 1000)).toBe(false);
    });
  }

  for (const t of TOOLS) {
    it(`[inv:no-write-without-approval] ${t.server}.${t.tool}: an approval already USED for one action cannot send changed arguments`, () => {
      const used = markUsed(approved(t), NOW);
      const changed = t.mutations[0][1];
      expect(canSend(used, argsHash(t.base), NOW + 3_600_000)).toBe(true);
      expect(canSend(used, argsHash(changed), NOW + 3_600_000)).toBe(false);
    });
  }

  for (const t of TOOLS) {
    it(`${t.server}.${t.tool}: reordering JSON keys does not change the hash and does not void`, () => {
      const reversed = Object.fromEntries(Object.entries(t.base).reverse());
      const shuffled = Object.fromEntries(Object.entries(t.base).sort(([a], [b]) => (a < b ? 1 : -1)));
      expect(Object.keys(reversed)).not.toEqual(Object.keys(t.base));
      const a = approved(t);
      for (const variant of [reversed, shuffled]) {
        expect(createApproval(subject(t, variant), policy, NOW).hash).toBe(a.hash);
        expect(canSend(a, argsHash(variant), NOW)).toBe(true);
      }
    });
  }

  it("whitespace BETWEEN JSON tokens does not change the hash (same parsed value)", () => {
    const t = TOOLS[0];
    const pretty = JSON.parse(JSON.stringify(t.base, null, 4)) as Record<string, unknown>;
    const compact = JSON.parse(JSON.stringify(t.base)) as Record<string, unknown>;
    expect(argsHash(pretty)).toBe(argsHash(compact));
    expect(canSend(approved(t), argsHash(pretty), NOW)).toBe(true);
  });

  const inString: Array<[string, (s: string) => string]> = [
    ["a trailing space", (s) => s + " "],
    ["a leading space", (s) => " " + s],
    ["a doubled inner space", (s) => s.replace(" ", "  ")],
    ["a newline", (s) => s.replace(" ", "\n")],
    ["a non-breaking space", (s) => s.replace(" ", "\u00a0")],
    ["a zero-width space", (s) => s + "\u200b"],
  ];
  for (const [name, change] of inString) {
    it(`[inv:no-write-without-approval] whitespace INSIDE a string value counts: ${name} voids the approval`, () => {
      const t = TOOLS[1];
      const a = approved(t);
      const args = { ...MSG, body: change(MSG.body) };
      expect(args.body).not.toBe(MSG.body);
      expect(canSend(a, argsHash(args), NOW)).toBe(false);
    });
  }

  it("void rate: 100% of value changes, 0% of key reorders", () => {
    let voided = 0;
    for (const { t, args } of all) if (!canSend(approved(t), argsHash(args), NOW)) voided++;
    expect(all.length).toBeGreaterThanOrEqual(24);
    expect(voided).toBe(all.length);
    let kept = 0;
    for (const t of TOOLS) {
      const reversed = Object.fromEntries(Object.entries(t.base).reverse());
      if (!canSend(approved(t), argsHash(reversed), NOW)) kept++;
    }
    expect(kept).toBe(0);
  });

  it("all mutations of all tools produce distinct hashes (no collisions among the cases)", () => {
    const hashes = new Set<string>();
    for (const t of TOOLS) hashes.add(createApproval(subject(t, t.base), policy, NOW).hash);
    for (const { t, args } of all) hashes.add(createApproval(subject(t, args), policy, NOW).hash);
    expect(hashes.size).toBe(TOOLS.length + all.length);
  });
});
