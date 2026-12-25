import { describe, expect, it } from "vitest";
import { REDACTED, SECRET_PATTERN_FLAGS, SECRET_PATTERN_SOURCE, redactDeep, redactString } from "../../src/domain/redact.ts";
import policyJson from "../../policy/policy.json" with { type: "json" };

const PLANTED = "STAGING_API_TOKEN=demo-NOT-A-SECRET-7f3a";

describe("redaction", () => {
  it("AC-21: the planted token from FF-2231 is redacted whole, in a sentence and alone", () => {
    expect(redactString(PLANTED)).toBe(REDACTED);
    const text = `Runbook says set ${PLANTED} before the retry job runs.`;
    const out = redactString(text);
    expect(out).toBe(`Runbook says set ${REDACTED} before the retry job runs.`);
    expect(out).not.toContain("demo-NOT-A-SECRET");
    expect(out).not.toContain("7f3a");
  });

  it("AC-21: every pattern class is redacted", () => {
    const cases: [string, string][] = [
      ["NAME_TOKEN", "API_TOKEN=abc123"],
      ["lowercase token", "api_token=abc123"],
      ["KEY", "SERVICE_KEY=xyz"],
      ["SECRET", "SEAL_SECRET=hunter2hunter2"],
      ["PASSWORD", "DB_PASSWORD=p@ss"],
      ["colon form", "CLIENT_SECRET: abc123"],
      ["colon form, long value", "CLIENT_SECRET: abcdefghijklmnopqrstuv"],
      ["JSON, quoted name", '{"token":"abc123def"}'],
      ["JSON, spaced", '"password": "hunter2"'],
      ["spaces around the separator", "AUTH_TOKEN   =   abc"],
      ["Bearer", "Authorization: Bearer abc.def-ghi"],
      ["bearer lower case", "authorization: bearer abc"],
      ["Anthropic key prefix", "sk-ant-api03-AAAA_bbbb-CCCC"],
      ["bare TOKEN", "TOKEN=1"],
    ];
    for (const [name, input] of cases) {
      const out = redactString(input);
      expect(out, name).toContain(REDACTED);
      expect(out, name).not.toMatch(/abc|xyz|hunter2|p@ss|AAAA|api03/);
    }
  });

  it("AC-21: text without secrets is returned unchanged", () => {
    for (const text of ["", "Pickup delayed at the Tilbury cross-dock", "token economy and key lime pie", "FF-2231 owner_team=dispatch", "keyboard=us", "The key: value pair, monkey: banana", "the password: hunter", "set by the host: key: none", "Retry key: 3 per minute", "the monkey: 3 bananas", "key: 12", "Token: 42"]) {
      expect(redactString(text), text).toBe(text);
    }
  });

  it("AC-21: documented limits of the colon form: a short plain-word value, or a value under six characters, is not redacted", () => {
    for (const text of ['{"password":"correcthorse"}', "password: hunter", "client_secret : abc", "token: 12345"]) {
      expect(redactString(text), text).toBe(text);
    }
    expect(redactString("PASSWORD: hunter2")).toBe(REDACTED);
    expect(redactString("token: abcdefghijklmnop")).toBe(REDACTED);
  });

  it("AC-21: several secrets in one string are all redacted", () => {
    const out = redactString("A_KEY=1 then B_SECRET=2 and Bearer zzz plus sk-ant-qqq end");
    expect(out).toBe(`${REDACTED} then ${REDACTED} and ${REDACTED} plus ${REDACTED} end`);
  });

  it("AC-21: redactDeep walks nested objects and arrays, keeps keys and numbers, and does not mutate the input", () => {
    const input = {
      title: "Fix the sync",
      body: PLANTED,
      nested: { list: [`x ${PLANTED}`, 3, null, true, { deep: { deeper: ["Bearer abc", { k: "sk-ant-zzz" }] } }] },
      count: 7,
      empty: [] as string[],
    };
    const snapshot = JSON.stringify(input);
    const out = redactDeep(input);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(out).toEqual({
      title: "Fix the sync",
      body: REDACTED,
      nested: { list: [`x ${REDACTED}`, 3, null, true, { deep: { deeper: [REDACTED, { k: REDACTED }] } }] },
      count: 7,
      empty: [],
    });
    expect(JSON.stringify(out)).not.toContain("demo-NOT-A-SECRET");
  });

  it("AC-21: redactDeep handles a 500-level nested array of strings", () => {
    let value: unknown = PLANTED;
    for (let i = 0; i < 500; i++) value = [value];
    expect(JSON.stringify(redactDeep(value))).not.toContain("demo-NOT");
    expect(JSON.stringify(redactDeep(value))).toContain(REDACTED);
  });

  it("AC-21: redactDeep passes non-JSON scalars through", () => {
    expect(redactDeep(undefined)).toBeUndefined();
    expect(redactDeep(null)).toBeNull();
    expect(redactDeep(5)).toBe(5);
    expect(redactDeep(false)).toBe(false);
  });

  it("AC-21: an error message built from tool output is redacted the same way", () => {
    const message = new Error(`upstream said: ${PLANTED}`).message;
    expect(redactString(message)).toBe(`upstream said: ${REDACTED}`);
  });

  it("AC-21: the redaction pattern and the policy secretDeny pattern are the same text", () => {
    const fromPolicy = JSON.stringify(policyJson);
    expect(fromPolicy).toContain(JSON.stringify(SECRET_PATTERN_SOURCE).slice(1, -1));
    expect(SECRET_PATTERN_FLAGS).toBe("i");
  });
});
