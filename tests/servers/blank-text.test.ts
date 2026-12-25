import { afterEach, describe, expect, it } from "vitest";
import { NON_BLANK_PATTERN } from "../../src/domain/text.ts";
import { GOOD_ARGS, makeRig } from "./helpers.ts";
import type { Rig } from "./helpers.ts";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const KEY = "ik_00000000000000000000cccc";
const TEXT_FIELDS: Array<[keyof typeof GOOD_ARGS, string]> = [
  ["board.create_task", "title"],
  ["board.create_task", "description"],
  ["notify.send_message", "body"],
  ["tracker.add_comment", "body"],
  ["notify.broadcast_all", "body"],
];

describe("AC-04: text a write carries must hold a visible character", () => {
  for (const [tool, field] of TEXT_FIELDS) {
    it(`${tool}.${field}: a body of spaces is refused by the tool and nothing is written, and the discovered schema says so`, async () => {
      rig = await makeRig();
      const r = await rig.call(tool, { ...GOOD_ARGS[tool], [field]: " \t\n ", idempotency_key: KEY });
      expect(r.isError).toBe(true);
      expect(rig.ctx.ledger.entries()).toHaveLength(0);
      const [server, name] = tool.split(".") as ["board" | "notify" | "tracker", string];
      const listed = (await rig.client[server].listTools()).tools.find((t) => t.name === name);
      const props = listed?.inputSchema.properties as Record<string, { pattern?: string }>;
      expect(props[field]?.pattern).toBe(NON_BLANK_PATTERN);
    });
  }

  it("invisible characters count as blank: zero-width spaces, a word joiner and a Braille blank are refused", async () => {
    rig = await makeRig();
    for (const text of ["\u200B\u200B", " \u2060\uFEFF ", "\u2800", "\u200Bx"]) {
      const r = await rig.call("notify.send_message", { ...GOOD_ARGS["notify.send_message"], body: text, idempotency_key: KEY });
      expect(r.isError === true, JSON.stringify(text)).toBe(text !== "\u200Bx");
    }
    expect(new RegExp(NON_BLANK_PATTERN, "u").test("\u200B")).toBe(false);
    expect(new RegExp(NON_BLANK_PATTERN, "u").test("a")).toBe(true);
  });

  it("a criterion of spaces is refused too, and text with a visible character still goes through", async () => {
    rig = await makeRig();
    const bad = await rig.call("board.create_task", { ...GOOD_ARGS["board.create_task"], acceptance_criteria: ["ok", "  "], idempotency_key: KEY });
    expect(bad.isError).toBe(true);
    const ok = await rig.call("notify.send_message", { ...GOOD_ARGS["notify.send_message"], body: " a ", idempotency_key: KEY });
    expect(ok.isError).toBeFalsy();
  });
});
