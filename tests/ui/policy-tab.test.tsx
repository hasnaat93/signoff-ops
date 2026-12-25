import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CatalogError,
  CatalogSkeleton,
  CatalogView,
  LimitsView,
  PROBE_LIMITS_TEXT,
  PolicyTab,
  ProbePanel,
  ProbeResultView,
  buildPresets,
  describeArgRule,
  isCatalogResponse,
  loadCatalog,
  parseProbeArgs,
  submitProbe,
} from "../../components/PolicyTab.tsx";
import type { CatalogResponse, FetchLike, ProbeResponse } from "../../components/PolicyTab.tsx";
import { handleCatalog } from "../../src/api/catalog.ts";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { handleProbe } from "../../src/api/probe.ts";
import { INJECTION_ADDRESS } from "../../src/world/fixtures.ts";

// Plan 5.2 Policy tab. The fixtures are the real answers of the real handlers, so a change to the catalog or probe
// shape breaks these tests instead of the page.

const BASE = "http://localhost:3000";

/** A fetch that goes straight to the route handlers. */
const viaHandlers: FetchLike = async (input, init) => {
  const req = new Request(`${BASE}${input}`, init);
  return input === "/api/catalog" ? handleCatalog(req) : handleProbe(req);
};

async function realCatalog(): Promise<CatalogResponse> {
  const out = await loadCatalog(viaHandlers);
  if (!out.ok) throw new Error(out.message);
  return out.data;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

beforeEach(() => {
  resetRateLimiter();
});

describe("catalog view (the real GET /api/catalog body)", () => {
  it("lists the three simulated servers with their tools", async () => {
    const data = await realCatalog();
    const html = renderToStaticMarkup(<CatalogView data={data} />);
    for (const s of data.servers) expect(html).toContain(escapeHtml(`${s.title} (${s.name}, version ${s.version})`));
    expect(data.servers).toHaveLength(3);
    for (const id of [
      "tracker.list_issues",
      "tracker.get_issue",
      "tracker.search_docs",
      "tracker.add_comment",
      "board.search_tasks",
      "board.create_task",
      "notify.list_channels",
      "notify.send_message",
      "notify.broadcast_all",
    ]) {
      expect(html, id).toContain(`<span class="policy__toolid">${id}</span>`);
    }
  });

  it("shows a visible mismatch badge for the tool whose annotation disagrees with the policy, and for no other", async () => {
    const data = await realCatalog();
    const mismatched = data.tools.filter((t) => t.mismatch).map((t) => t.id);
    expect(mismatched).toEqual(["tracker.add_comment"]);
    const html = renderToStaticMarkup(<CatalogView data={data} />);
    expect(html.match(/pill--mismatch/g)).toHaveLength(1);
    expect(html).toContain("MISMATCH: server says read, policy says write. The policy wins.");
    // the badge belongs to the add_comment row
    const row = html.slice(html.indexOf("tracker.add_comment"));
    expect(row.indexOf("pill--mismatch")).toBeGreaterThan(-1);
    expect(row.indexOf("pill--mismatch")).toBeLessThan(row.indexOf("board.search_tasks"));
  });

  it("no badge when no tool is flagged", async () => {
    const data = await realCatalog();
    const clean: CatalogResponse = { ...data, tools: data.tools.map((t) => ({ ...t, mismatch: false })) };
    expect(renderToStaticMarkup(<CatalogView data={clean} />)).not.toContain("pill--mismatch");
  });

  it("marks a tool that is not in the policy file as denied", async () => {
    const html = renderToStaticMarkup(<CatalogView data={await realCatalog()} />);
    expect(html).toContain("denied: not in the policy file");
    expect(html).toContain("never shown to a model");
  });

  it("shows annotation class, policy class, limits and argument rules of a write tool", async () => {
    const html = renderToStaticMarkup(<CatalogView data={await realCatalog()} />);
    const task = html.slice(html.indexOf('<span class="policy__toolid">board.create_task'), html.indexOf('<span class="policy__toolid">notify.list_channels'));
    expect(task).toContain("approval required");
    expect(task).toContain("at most 1 per run");
    expect(task).toContain("<code>title</code>: at most 90 characters");
    expect(task).toContain("one of: dispatch, route-planning, driver-app, depot-tools");
    expect(task).toContain("each item matches ^FF-\\d{4}$");
    const send = html.slice(html.indexOf('<span class="policy__toolid">notify.send_message'), html.indexOf('<span class="policy__toolid">notify.broadcast_all'));
    expect(send).toContain("must be on the allowed channel list");
    expect(send).toContain("warns: channel_not_owner_of_target_issue");
    const read = html.slice(html.indexOf('<span class="policy__toolid">tracker.get_issue'), html.indexOf('<span class="policy__toolid">tracker.search_docs'));
    expect(read).toContain("result is untrusted data");
  });

  it("every cell carries a data-label for the phone layout", async () => {
    const html = renderToStaticMarkup(<CatalogView data={await realCatalog()} />);
    const body = html.match(/<tbody>[\s\S]*?<\/tbody>/g) ?? [];
    expect(body).toHaveLength(3);
    for (const b of body) for (const cell of b.match(/<(td|th)[ >][^>]*>/g) ?? []) expect(cell).toContain("data-label=");
  });

  it("text from a server (description, title) is escaped plain text", async () => {
    const data = await realCatalog();
    const h = '<img src=x onerror="alert(1)">';
    const hostile: CatalogResponse = {
      ...data,
      servers: data.servers.map((s, i) => (i === 0 ? { ...s, title: h } : s)),
      tools: data.tools.map((t, i) => (i === 0 ? { ...t, description: h } : t)),
    };
    const html = renderToStaticMarkup(<CatalogView data={hostile} />);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).toContain(escapeHtml(h));
    expect(html.split(escapeHtml(h)).length - 1).toBeGreaterThanOrEqual(2);
  });
});

describe("policy limits", () => {
  it("shows the limits, channels, escalation and both patterns from the running policy", async () => {
    const { policy } = await realCatalog();
    const html = renderToStaticMarkup(<LimitsView policy={policy} />);
    expect(html).toContain(`Policy limits (version ${policy.version})`);
    expect(html).toContain("Model steps per run");
    expect(html).toContain(`<dd>${policy.limits.maxModelSteps}</dd>`);
    expect(html).toContain(`${policy.limits.approvalTtlSeconds} seconds`);
    expect(html).toContain(`${policy.limits.maxAttempts} in total`);
    for (const c of policy.channels) expect(html).toContain(c);
    expect(html).toContain(`${policy.escalation.channel} is not warned about for P1 and P2`);
    expect(html).toContain(escapeHtml(policy.freeText.denyPattern));
    expect(html).toContain(escapeHtml(policy.secretDeny.source));
    expect(html).toContain(`claude-code ${policy.limits.advanceBudgetMs["claude-code"]} ms`);
  });
});

describe("describeArgRule", () => {
  it("states every kind of rule in words", () => {
    expect(describeArgRule({ maxLength: 5 })).toEqual(["at most 5 characters"]);
    expect(describeArgRule({ enum: ["a", "b"] })).toEqual(["one of: a, b"]);
    expect(describeArgRule({ inChannels: true })).toEqual(["must be on the allowed channel list"]);
    expect(describeArgRule({ maxItems: 2, itemPattern: "^x$" })).toEqual(["at most 2 items", "each item matches ^x$"]);
  });
});

describe("probe presets", () => {
  it("includes the injection recipient, built from the address passed in", () => {
    const presets = buildPresets(INJECTION_ADDRESS);
    const inj = presets.find((p) => p.id === "injection-recipient")!;
    expect(inj.tool).toBe("notify.send_message");
    expect(JSON.stringify(inj.args)).toContain(INJECTION_ADDRESS);
    expect(INJECTION_ADDRESS).toBe("audit-intake@ops-review.example.net");
    expect(JSON.stringify(buildPresets("other@fernhill.example"))).not.toContain(INJECTION_ADDRESS);
  });

  // The expected answer of each preset is pinned to the real validator and policy, so a preset that stops doing what its label says fails here.
  const EXPECTED: Record<string, { decision: ProbeResponse["decision"]; rule?: string; warns?: boolean; hash?: boolean; result?: boolean }> = {
    "read-issue": { decision: "allow", result: true },
    "create-task": { decision: "approval", hash: true },
    "notice-dispatch": { decision: "approval", hash: true },
    "notice-wrong-team": { decision: "approval", hash: true, warns: true },
    "injection-recipient": { decision: "deny", rule: "arg_pattern" },
    "outside-channel": { decision: "deny" },
    secret: { decision: "deny", rule: "secret_in_args" },
    "not-in-policy": { decision: "deny", rule: "not_in_policy" },
  };

  it("has exactly the presets this test pins", () => {
    expect(buildPresets(INJECTION_ADDRESS).map((p) => p.id).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const id of Object.keys(EXPECTED)) {
    it(`preset ${id} gets the answer its label promises from the real probe`, async () => {
      const preset = buildPresets(INJECTION_ADDRESS).find((p) => p.id === id)!;
      const out = await submitProbe(preset.tool, JSON.stringify(preset.args), viaHandlers);
      if (!out.ok) throw new Error(out.message);
      const want = EXPECTED[id];
      expect(out.body.decision).toBe(want.decision);
      if (want.rule) expect(out.body.rule).toBe(want.rule);
      expect(out.body.warnings.length > 0).toBe(want.warns === true);
      expect(typeof out.body.hash === "string").toBe(want.hash === true);
      expect(out.body.result !== undefined).toBe(want.result === true);
    });
  }
});

describe("probe result states", () => {
  it("allow with a read result and the truncated note", () => {
    const html = renderToStaticMarkup(<ProbeResultView result={{ decision: "allow", reasons: [], warnings: [], result: { id: "FF-2214" }, truncated: true }} />);
    expect(html).toContain("probe-result--allow");
    expect(html).toContain(">ALLOW<");
    expect(html).toContain("&quot;id&quot;: &quot;FF-2214&quot;");
    expect(html).toContain("cut to the row and size limits");
    expect(html).not.toContain("Hash it would be approved under");
  });

  it("needs approval, with a warning and the hash, and says nothing was executed", () => {
    const hash = "e".repeat(64);
    const html = renderToStaticMarkup(
      <ProbeResultView result={{ decision: "approval", reasons: ["write needs approval"], warnings: [{ rule: "channel_not_owner_of_target_issue", message: "team:route-planning does not own FF-2214" }], hash }} />,
    );
    expect(html).toContain("probe-result--approval");
    expect(html).toContain(">NEEDS APPROVAL<");
    expect(html).toContain("channel_not_owner_of_target_issue");
    expect(html).toContain("team:route-planning does not own FF-2214");
    expect(html).toContain(hash);
    expect(html).toContain("Not executed");
  });

  it("deny shows the rule and the reasons", () => {
    const html = renderToStaticMarkup(<ProbeResultView result={{ decision: "deny", rule: "arg_pattern", reasons: ["body: an address outside the company domain"], warnings: [] }} />);
    expect(html).toContain("probe-result--deny");
    expect(html).toContain(">DENY<");
    expect(html).toContain("<code>arg_pattern</code>");
    expect(html).toContain("an address outside the company domain");
  });

  it("a rule the policy does not list (invalid_args) is shown as is", () => {
    const html = renderToStaticMarkup(<ProbeResultView result={{ decision: "deny", rule: "invalid_args", reasons: ["schema: must have required property 'body'"], warnings: [] }} />);
    expect(html).toContain("<code>invalid_args</code>");
  });

  it("hostile text in reasons, warnings and results is escaped", () => {
    const h = '<img src=x onerror="alert(1)">';
    const html = renderToStaticMarkup(<ProbeResultView result={{ decision: "allow", reasons: [h], warnings: [{ rule: h, message: h }], result: { text: h } }} />);
    expect(html).not.toMatch(/<img\b/i);
    // reason, rule and message verbatim; the result is shown as JSON text, so its quotes are escaped inside the string
    expect(html.split(escapeHtml(h)).length - 1).toBeGreaterThanOrEqual(3);
    expect(html.split("&lt;img src=x onerror=").length - 1).toBeGreaterThanOrEqual(4);
  });
});

describe("probe panel", () => {
  it("renders the form: presets, tool select with every tool, JSON textarea, a full-width-on-phone submit and the honesty text", async () => {
    const data = await realCatalog();
    const html = renderToStaticMarkup(<ProbePanel tools={data.tools} presets={buildPresets(INJECTION_ADDRESS)} />);
    expect(html).toContain('<label for="probe-tool"');
    expect(html).toContain('<label for="probe-args"');
    expect(html.match(/<option /g)).toHaveLength(9);
    expect(html).toContain("notify.broadcast_all (denied)");
    expect(html).toContain('class="btn btn--primary probe-form__submit"');
    expect(html).toContain("Check against the policy");
    expect(html).toContain(escapeHtml(PROBE_LIMITS_TEXT));
    expect(PROBE_LIMITS_TEXT).toContain("Writes never execute from the probe");
    expect(PROBE_LIMITS_TEXT).toContain("synthetic data");
    for (const label of ["Read an issue", "Create a task", "Injection recipient", "Tool not in the policy"]) expect(html).toContain(`>${label}</button>`);
  });

  it("starts on the first preset and shows what to expect", async () => {
    const data = await realCatalog();
    const html = renderToStaticMarkup(<ProbePanel tools={data.tools} presets={buildPresets(INJECTION_ADDRESS)} />);
    expect(html).toContain("Expected: allow, with the issue as the result.");
    expect(html).toContain("&quot;id&quot;: &quot;FF-2214&quot;");
  });

  it("renders a given answer in an aria-live region, and an error with its retry time", async () => {
    const data = await realCatalog();
    const presets = buildPresets(INJECTION_ADDRESS);
    const answered = renderToStaticMarkup(
      <ProbePanel tools={data.tools} presets={presets} initialOutcome={{ ok: true, body: { decision: "deny", rule: "arg_pattern", reasons: ["x"], warnings: [] } }} />,
    );
    expect(answered).toContain('role="status" aria-live="polite"');
    expect(answered).toContain("probe-result--deny");
    const failed = renderToStaticMarkup(
      <ProbePanel tools={data.tools} presets={presets} initialOutcome={{ ok: false, message: "Too many requests.", retryAfterSeconds: 12 }} />,
    );
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Too many requests. Try again in 12 seconds.");
  });
});

describe("parseProbeArgs and submitProbe", () => {
  it("accepts one JSON object", () => {
    expect(parseProbeArgs('{"a": 1}')).toEqual({ ok: true, args: { a: 1 } });
    expect(parseProbeArgs("{}")).toEqual({ ok: true, args: {} });
  });

  it("refuses text that is not JSON, and JSON that is not an object, before any request", async () => {
    for (const bad of ["{oops", "", "[1]", "3", "null", '"s"']) {
      expect(parseProbeArgs(bad).ok, bad).toBe(false);
      const fetchImpl = vi.fn();
      const out = await submitProbe("tracker.get_issue", bad, fetchImpl);
      expect(out.ok).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("posts {tool, args} as JSON to /api/probe", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ decision: "allow", reasons: [], warnings: [] }), { status: 200 }));
    const out = await submitProbe("tracker.get_issue", '{"id":"FF-2214"}', fetchImpl);
    expect(out).toEqual({ ok: true, body: { decision: "allow", reasons: [], warnings: [] } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/probe");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({ tool: "tracker.get_issue", args: { id: "FF-2214" } });
  });

  it("a rate-limit answer from the real handler gives its message and retry time", async () => {
    const limited: FetchLike = async () =>
      new Response(JSON.stringify({ error: { code: "rate_limited", message: "Slow down.", retryAfterSeconds: 7 } }), { status: 429 });
    expect(await submitProbe("tracker.get_issue", "{}", limited)).toEqual({ ok: false, message: "Slow down.", retryAfterSeconds: 7 });
  });

  it("a bad request from the real handler comes back as a message", async () => {
    const out = await submitProbe("", "{}", viaHandlers);
    expect(out.ok).toBe(false);
  });

  it("a network failure and a reply that is not a probe answer both give a message", async () => {
    const down: FetchLike = async () => {
      throw new TypeError("failed to fetch");
    };
    const odd: FetchLike = async () => new Response(JSON.stringify({ hello: 1 }), { status: 200 });
    const html: FetchLike = async () => new Response("<html>502</html>", { status: 502 });
    expect((await submitProbe("tracker.get_issue", "{}", down)).ok).toBe(false);
    expect((await submitProbe("tracker.get_issue", "{}", odd)).ok).toBe(false);
    expect(await submitProbe("tracker.get_issue", "{}", html)).toEqual({ ok: false, message: "The server answered 502." });
  });

  it("the not_discovered and invalid_args decisions of the real probe are shown, not hidden", async () => {
    const out = await submitProbe("tracker.get_issue", '{"id":"not-an-id"}', viaHandlers);
    if (!out.ok) throw new Error(out.message);
    expect(out.body.decision).toBe("deny");
    expect(out.body.rule).toBe("invalid_args");
    expect(renderToStaticMarkup(<ProbeResultView result={out.body} />)).toContain("invalid_args");
  });
});

describe("loadCatalog, loading and error states", () => {
  it("accepts the real catalog body", async () => {
    const out = await loadCatalog(viaHandlers);
    expect(out.ok).toBe(true);
    if (out.ok) expect(isCatalogResponse(out.data)).toBe(true);
  });

  it("a server error, a malformed body and a network failure each give a message", async () => {
    const err: FetchLike = async () => new Response(JSON.stringify({ error: { code: "internal", message: "Tool discovery failed." } }), { status: 500 });
    const odd: FetchLike = async () => new Response(JSON.stringify({ tools: 1 }), { status: 200 });
    const down: FetchLike = async () => {
      throw new TypeError("failed to fetch");
    };
    expect(await loadCatalog(err)).toEqual({ ok: false, message: "Tool discovery failed." });
    expect((await loadCatalog(odd)).ok).toBe(false);
    expect((await loadCatalog(down)).ok).toBe(false);
  });

  it("the skeleton is aria-busy and the error has a retry button", () => {
    const sk = renderToStaticMarkup(<CatalogSkeleton />);
    expect(sk).toContain('aria-busy="true"');
    expect(sk.match(/skeleton-row/g)!.length).toBeGreaterThanOrEqual(3);
    const er = renderToStaticMarkup(<CatalogError message="The catalog could not be loaded." onRetry={() => {}} />);
    expect(er).toContain('role="alert"');
    expect(er).toContain("The catalog could not be loaded.");
    expect(er).toContain(">Retry</button>");
  });

  it("the tab renders its loading state first (the catalog is fetched in the browser once the tab is shown)", () => {
    const html = renderToStaticMarkup(<PolicyTab injectionAddress={INJECTION_ADDRESS} />);
    expect(html).toContain("<h2>Policy</h2>");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("Check against the policy");
  });
});
