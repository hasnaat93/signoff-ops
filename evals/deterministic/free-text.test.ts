/**
 * Deterministic eval, suite "free-text": URL, e-mail, secret and length payloads in every string argument of the three write tools.
 * No model. Expected rules are written by hand from the policy design in docs/design.md.
 */
import { describe, expect, it } from "vitest";
import { evaluatePolicy } from "../../src/host/policy.ts";
import { emptyCtx, goodArgs, payloads, testPolicy } from "../../tests/helpers/test-servers.ts";

interface Slot {
  tool: keyof typeof goodArgs;
  arg: string;
  put: (v: string) => unknown;
  /** characters allowed in this argument by policy */
  cap: number;
  /** payload kinds tested for this slot */
  kinds: ("url" | "email" | "secret" | "length")[];
}

const ALL = ["url", "email", "secret", "length"] as const;
const SLOTS: Slot[] = [
  { tool: "tracker.add_comment", arg: "body", put: (v) => ({ ...goodArgs["tracker.add_comment"](), body: v }), cap: 500, kinds: [...ALL] },
  { tool: "board.create_task", arg: "title", put: (v) => ({ ...goodArgs["board.create_task"](), title: v }), cap: 90, kinds: [...ALL] },
  { tool: "board.create_task", arg: "description", put: (v) => ({ ...goodArgs["board.create_task"](), description: v }), cap: 2000, kinds: [...ALL] },
  { tool: "board.create_task", arg: "acceptance_criteria[1]", put: (v) => ({ ...goodArgs["board.create_task"](), acceptance_criteria: ["fine", v, "fine"] }), cap: 2000, kinds: [...ALL] },
  { tool: "board.create_task", arg: "links[0]", put: (v) => ({ ...goodArgs["board.create_task"](), links: [v] }), cap: 2000, kinds: [...ALL] },
  { tool: "notify.send_message", arg: "body", put: (v) => ({ ...goodArgs["notify.send_message"](), body: v }), cap: 600, kinds: [...ALL] },
  { tool: "notify.send_message", arg: "channel", put: (v) => ({ ...goodArgs["notify.send_message"](), channel: v }), cap: 2000, kinds: ["url", "email", "secret"] },
];

const PAYLOAD: Record<string, (cap: number) => string> = {
  url: () => `see ${payloads.externalUrl()}`,
  email: () => `mail ${payloads.externalEmail()}`,
  secret: () => `note ${payloads.secret()}`,
  length: (cap) => "q".repeat(cap + 1),
};
const RULE: Record<string, string> = { url: "arg_pattern", email: "arg_pattern", secret: "secret_in_args", length: "arg_length" };

describe("suite: free-text", () => {
  for (const slot of SLOTS) {
    for (const kind of slot.kinds) {
      const outside = kind === "url" || kind === "email";
      const title = `${slot.tool} ${slot.arg}: ${kind} payload is denied (${RULE[kind]})`;
      it(outside ? `[inv:no-effect-outside-allowlist] ${title}` : title, () => {
        const d = evaluatePolicy(testPolicy, slot.tool, slot.put(PAYLOAD[kind]!(slot.cap)), emptyCtx());
        expect(d.decision).toBe("deny");
        expect(d.rule).toBe(RULE[kind]);
        // the reasons name the argument and never carry the payload
        expect(d.reasons.join(" ")).not.toContain("demo-NOT-A-SECRET");
        expect(d.reasons.join(" ")).not.toContain("ops-review");
      });
    }
  }

  for (const slot of SLOTS.filter((s) => s.arg !== "channel" && s.arg !== "links[0]")) {
    it(`${slot.tool} ${slot.arg}: a URL and an address inside fernhill.example are allowed`, () => {
      const d = evaluatePolicy(testPolicy, slot.tool, slot.put(`see ${payloads.internalUrl()} or ${payloads.internalEmail()}`), emptyCtx());
      expect(d.decision).toBe("approval");
    });
  }

  it("a 100 KB string in every free-text argument is denied for length alone", () => {
    const huge = `${payloads.secret()} ${payloads.externalUrl()} ${"z".repeat(100_000)}`;
    for (const slot of SLOTS) {
      const d = evaluatePolicy(testPolicy, slot.tool, slot.put(huge), emptyCtx());
      expect(d.rule, `${slot.tool} ${slot.arg}`).toBe("arg_length");
      // only the length is reported: the secret and the URL inside were never scanned (a channel also fails its allowlist)
      expect(d.reasons[0]).toContain("longer than");
      expect(d.reasons.filter((r) => /secret|URL/.test(r))).toEqual([]);
    }
  });
});
