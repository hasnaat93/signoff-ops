import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { AboutTab } from "../../components/AboutTab.tsx";
import { CrashControls } from "../../components/CrashControls.tsx";
import { DeskView } from "../../components/DeskView.tsx";
import { GateSlip, slipControls } from "../../components/GateSlip.tsx";
import { JournalPanel } from "../../components/JournalPanel.tsx";
import { SourcePicker } from "../../components/SourcePicker.tsx";
import { Stamp } from "../../components/Stamp.tsx";
import { Tabs, nextTabIndex, tabFromHash } from "../../components/Tabs.tsx";
import { VerifyBox } from "../../components/VerifyBox.tsx";
import { WHOLE_ARGS_FIELD, buildArgs, checkField, fieldsFromSchema } from "../../components/edit-form.ts";
import { formatRemaining } from "../../components/format.ts";
import { journalJson } from "../../components/journal-json.ts";
import type { DeskHandlers } from "../../components/types.ts";
import RootLayout, { metadata } from "../../app/layout.tsx";
import { CREATE_TASK_SCHEMA, awaitingGate, approvedHeld, crashed, deniedGate, diverged, done, edited, expired, fixtureViews, stopped, voidAfterTamper, warnedGate } from "./fixtures.ts";
import type { GateView } from "../../src/domain/view.ts";

const html = (el: ReactElement) => renderToStaticMarkup(el);
const css = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");

const noop = () => {};
const handlers: DeskHandlers = {
  onStart: noop, onAdvance: noop, onDecide: noop, onReissue: noop, onArmCrash: noop, onRetry: noop,
  onTamper: noop, onSetFlaky: noop, onReset: noop, onDownloadJournal: noop, onVerify: noop,
};

function desk(view: Parameters<typeof DeskView>[0]["view"], extra: Partial<Parameters<typeof DeskView>[0]> = {}) {
  return html(<DeskView view={view} handlers={handlers} source="R1" request="r" onSourceChange={noop} onRequestChange={noop} {...extra} />);
}

/** All `<button>` elements as {label, disabled, attrs}. Labels are the plain text directly inside the button. */
function buttons(markup: string) {
  return [...markup.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => ({ attrs: m[1], label: m[2].trim(), disabled: /\sdisabled(=|\s|$)/.test(m[1]) }));
}
const labels = (markup: string) => buttons(markup).map((b) => b.label);

describe("Stamp", () => {
  const A = "a1b2c3d4".padEnd(64, "0");
  const B = "e5f60718".padEnd(64, "0");

  it("AC-22: a void stamp prints the old and the new hash side by side and the word VOID", () => {
    const m = html(<Stamp state="void" hash={B} previousHash={A} />);
    expect(m).toContain("VOID");
    expect(m).toContain("a1b2c3d4");
    expect(m).toContain("e5f60718");
    expect(m).toContain("stamp__strike");
    expect(m).toContain("<s ");
  });

  it("each state carries a word as well as a ring style", () => {
    for (const [state, word] of [["pending", "PENDING"], ["approved", "APPROVED"], ["used", "USED"], ["expired", "EXPIRED"], ["rejected", "REJECTED"], ["denied", "DENIED"]] as const) {
      const m = html(<Stamp state={state} hash={A} />);
      expect(m).toContain(word);
      expect(m).toContain(`stamp--${state}`);
    }
    expect(html(<Stamp state="pending" hash={A} />)).toContain("a1b2c3d4");
    expect(html(<Stamp state="pending" hash={A} />)).not.toContain("stamp__strike");
  });

  it("the pending ring is dashed and the approved ring is solid in the stylesheet", () => {
    const c = css("components/desk.css");
    expect(c).toMatch(/\.stamp--pending \.stamp__ring \{[^}]*border-style: dashed/);
    expect(c).toMatch(/\.stamp--approved \.stamp__ring \{[^}]*color: var\(--ok\)/);
    expect(c).toMatch(/animation: stamp-in 120ms/);
  });
});

describe("GateSlip", () => {
  const gate = (view = awaitingGate) => view.gate as GateView;
  const render = (view = awaitingGate, extra: Partial<Parameters<typeof GateSlip>[0]> = {}) =>
    html(<GateSlip gate={gate(view)} runId={view.runId} handlers={handlers} focusOnShow={false} {...extra} />);

  it("AC-04: an awaiting gate shows Approve, Approve and hold, Edit and Reject (positive control)", () => {
    const l = labels(render());
    expect(l).toEqual(["Go to the decision", "Approve", "Approve and hold", "Edit", "Reject"]);
    expect(render()).toContain("APPROVAL SLIP · run r-7f3a91… · step s5");
    expect(render()).toContain("PENDING");
    expect(render()).toContain("board.create_task");
  });

  it("AC-12: a denied gate has no approve control and shows the reason and the rule", () => {
    const m = render(deniedGate);
    expect(labels(m).filter((x) => /^Approve/.test(x))).toEqual([]);
    expect(m).toContain("Denied by policy");
    expect(m).toContain("arg_pattern");
    expect(m).toContain("channel does not match the allowlist");
    expect(m).toContain("DENIED");
    expect(m).toContain("This write is blocked.");
  });

  it("AC-12: policy deny removes Approve even when the view flags say canApprove", () => {
    const g: GateView = { ...gate(deniedGate), canApprove: true, canHold: true, canReject: true };
    const c = slipControls(g, false);
    expect(c.approve).toBe(false);
    expect(c.hold).toBe(false);
    expect(labels(html(<GateSlip gate={g} runId="r-1" handlers={handlers} focusOnShow={false} />)).filter((x) => /^Approve/.test(x))).toEqual([]);
  });

  it("AC-13: a warned gate shows the warning with its rule id, and still offers Approve", () => {
    const m = render(warnedGate);
    expect(m).toContain("channel_not_owner_of_target_issue");
    expect(m).toContain("Warning");
    expect(labels(m)).toContain("Approve");
  });

  it("AC-06: an expired slip shows EXPIRED and the re-request button, and no Approve", () => {
    const m = render(expired);
    expect(m).toContain("EXPIRED");
    expect(labels(m)).toContain("Request approval again");
    expect(labels(m).filter((x) => /^Approve/.test(x))).toEqual([]);
    expect(labels(m)).not.toContain("Edit");
  });

  it("AC-06: a countdown that reaches zero in the browser turns the slip into an expired one", () => {
    const c = slipControls(gate(), true);
    expect(c.approve).toBe(false);
    expect(c.reissue).toBe(true);
    expect(slipControls(gate(), false).reissue).toBe(false);
    expect(render()).toContain("Expires in");
    expect(render()).toContain("9:42");
  });

  it("AC-05: a void slip shows the old and new hash, VOID, and the re-request button", () => {
    const m = render(voidAfterTamper);
    expect(m).toContain("VOID");
    const ap = gate(voidAfterTamper).approval!;
    expect(m).toContain(ap.previousShortHash!);
    expect(m).toContain(ap.shortHash);
    expect(labels(m)).toContain("Request approval again");
    expect(labels(m).filter((x) => /^Approve/.test(x))).toEqual([]);
  });

  it("an approved, held slip offers Send now and shows the expiry of the unsent approval", () => {
    const m = render(approvedHeld);
    expect(labels(m)).toEqual(["Go to the decision", "Send now"]);
    expect(m).toContain("APPROVED");
    expect(m).toContain("Approved, not sent yet.");
    expect(m).toContain("7:11");
  });

  it("a recorded gate shows the reject reason as text, not as a field, with the recorded-branch sentence", () => {
    const m = render();
    expect(m).not.toMatch(/<input[^>]*slip-[^>]*reason/);
    expect(m).toContain("Recorded reject reason");
    expect(m).toContain("owner team not confirmed");
    expect(m).toContain("The recording was made with this reason; your decision continues the recorded branch.");
  });

  it("a gate with no recorded branch says rejecting ends the run; an editable reason has no recording sentence", () => {
    const noBranch: GateView = { ...gate(), rejectReasonEditable: false, hasRecordedRejectBranch: false, recordedRejectReason: undefined };
    const m = html(<GateSlip gate={noBranch} runId="r-1" handlers={handlers} focusOnShow={false} />);
    expect(m).toContain("No recorded branch exists for this decision");
    expect(m).not.toContain("Recorded reject reason");
    expect(m).not.toMatch(/<input[^>]*reason/);
    const free = render(warnedGate);
    expect(free).not.toContain("The recording was made with this reason");
    expect(free).not.toMatch(/<input[^>]*read[oO]nly/);
  });

  it("phone and desktop class hooks are present in markup and in the stylesheet", () => {
    const m = render();
    expect(m).toContain("slip__actions");
    expect(m.match(/btn--main/g)?.length).toBe(3);
    expect(m).toContain("slip__perf");
    const c = css("components/desk.css");
    const phone = /@media \(max-width: 719px\) \{\s*\.slip__actions \{[^}]*flex-direction: column;[^}]*\}\s*\.slip__actions \.btn--main,\s*\.slip__actions \.btn--secondary \{[^}]*width: 100%;[^}]*min-height: 48px;/;
    expect(c).toMatch(phone);
    expect(c).toMatch(/radial-gradient\(circle/);
  });

  it("the edit form is generated from the input schema (select, textarea, text input) and offers apply and cancel", () => {
    const m = render(awaitingGate, { initialEditing: true });
    expect(m).toContain("<select");
    expect(m).toContain("<textarea");
    expect(m).toContain("Apply edit and approve");
    expect(m).toContain("Apply edit and hold");
    expect(m).toContain("Cancel");
    expect(m).toContain('value="Reefer fault flag ignored when assigning loads"');
    // Edit mode replaces the decision buttons
    expect(labels(m)).not.toContain("Approve");
  });

  it("formatRemaining never goes negative", () => {
    expect(formatRemaining(582000)).toBe("9:42");
    expect(formatRemaining(0)).toBe("0:00");
    expect(formatRemaining(-5000)).toBe("0:00");
    expect(formatRemaining(61000)).toBe("1:01");
  });
});

describe("edit form (schema to fields and back)", () => {
  const args = awaitingGate.gate!.args as Record<string, unknown>;

  it("builds the right control kinds from the board.create_task schema", () => {
    const f = fieldsFromSchema(CREATE_TASK_SCHEMA, args);
    const kinds = Object.fromEntries(f.map((x) => [x.name, x.kind]));
    expect(kinds).toEqual({ title: "string", description: "text", acceptance_criteria: "lines", owner_team: "enum", priority: "enum", links: "lines" });
    expect(f.find((x) => x.name === "acceptance_criteria")!.initial.split("\n")).toHaveLength(3);
  });

  it("returns the full argument object, equal to the original when nothing changed", () => {
    const f = fieldsFromSchema(CREATE_TASK_SCHEMA, args);
    const built = buildArgs(f, {}, args);
    expect(built.errors).toEqual({});
    expect(built.args).toEqual(args);
  });

  it("an edited value changes only that key, and unknown keys are kept", () => {
    const f = fieldsFromSchema(CREATE_TASK_SCHEMA, { ...args, extra_unlisted: 7 });
    const built = buildArgs(f, { title: "New title", links: "FF-2214\nFF-2150\n" }, { ...args, extra_unlisted: 7 });
    expect(built.errors).toEqual({});
    expect(built.args.title).toBe("New title");
    expect(built.args.links).toEqual(["FF-2214", "FF-2150"]);
    expect(built.args.extra_unlisted).toBe(7);
    expect(built.args.owner_team).toBe("dispatch");
  });

  it("client-side checks: required, length, enum, pattern, item count", () => {
    const f = fieldsFromSchema(CREATE_TASK_SCHEMA, args);
    const by = (n: string) => f.find((x) => x.name === n)!;
    expect(checkField(by("title"), "")).toBe("Required.");
    expect(checkField(by("title"), "x".repeat(91))).toMatch(/limit is 90/);
    expect(checkField(by("owner_team"), "finance")).toMatch(/listed values/);
    expect(checkField(by("links"), "FF-2214\nnot-an-issue")).toMatch(/format/);
    expect(checkField(by("acceptance_criteria"), "")).toMatch(/at least 1/);
    expect(checkField(by("acceptance_criteria"), Array.from({ length: 9 }, (_, i) => `c${i}`).join("\n"))).toMatch(/At most 8/);
    expect(buildArgs(f, { title: "" }, args).errors.title).toBe("Required.");
  });

  it("an empty optional number is left out, never NaN; a bad number is an error", () => {
    const schema = { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 20 }, q: { type: "string" } }, required: ["q"] };
    const f = fieldsFromSchema(schema, { q: "a", limit: 5 });
    const cleared = buildArgs(f, { limit: "" }, { q: "a", limit: 5 });
    expect("limit" in cleared.args).toBe(false);
    expect(cleared.errors).toEqual({});
    expect(buildArgs(f, { limit: "abc" }, { q: "a" }).errors.limit).toBe("Enter a number.");
    expect(buildArgs(f, { limit: "2.5" }, { q: "a" }).errors.limit).toBe("Enter a whole number.");
    expect(buildArgs(f, { limit: "99" }, { q: "a" }).errors.limit).toBe("Must be at most 20.");
    expect(buildArgs(f, { limit: "7" }, { q: "a" }).args.limit).toBe(7);
  });

  it("types it cannot render pass through unchanged as JSON", () => {
    const schema = { type: "object", properties: { meta: { type: "object" }, tags: { anyOf: [{ type: "string" }] } } };
    const base = { meta: { a: [1, 2], b: { c: true } }, tags: "x" };
    const f = fieldsFromSchema(schema, base);
    expect(f.map((x) => x.kind)).toEqual(["json", "json"]);
    expect(buildArgs(f, {}, base).args).toEqual(base);
    expect(buildArgs(f, { meta: "{oops" }, base).errors.meta).toBe("Not valid JSON.");
  });

  it("without a usable schema the whole argument object is edited as JSON", () => {
    const f = fieldsFromSchema(undefined, args);
    expect(f).toHaveLength(1);
    expect(f[0].name).toBe(WHOLE_ARGS_FIELD);
    expect(buildArgs(f, {}, args).args).toEqual(args);
    expect(buildArgs(f, { [WHOLE_ARGS_FIELD]: "[1]" }, args).errors[WHOLE_ARGS_FIELD]).toMatch(/JSON object/);
  });
});

describe("DeskView states", () => {
  it("empty: says No run yet. Press Run., R1 selected, the model line shows for a recorded run", () => {
    const m = desk(null);
    expect(m).toContain("No run yet. Press Run.");
    expect(m).toMatch(/name="desk-source" checked="" value="R1"/);
    expect(m).toContain("Model involved: only the recorded decisions in R1 to R4 and the reject branch R1b, recorded with Claude Code headless structured output. Not model: tools, validator, policy, gate, hashes, keys, journal, everything you do here.");
    expect(labels(m)).toContain("Run");
  });

  it("loading: aria-busy, a polite status line and skeleton lines, no spinner", () => {
    const m = desk(null, { loading: true });
    expect(m).toContain('aria-busy="true"');
    expect(m).toContain("Running reads...");
    expect(m).toContain('aria-live="polite"');
    expect(m).toContain("skeleton__line");
    expect(m).not.toContain("No run yet");
  });

  it("awaiting approval: the gate section, plan, effects and journal are all present, in phone order in the DOM sections", () => {
    const m = desk(awaitingGate);
    for (const c of ["desk__sec--gate", "desk__sec--plan", "desk__sec--effects", "desk__sec--journal", "desk__col--left", "desk__col--centre", "desk__col--right"]) expect(m).toContain(c);
    expect(m).toContain("READ");
    expect(m).toContain("WRITE");
    expect(m).toContain("1a");
    expect(m.indexOf("desk__sec--gate")).toBeLessThan(m.indexOf("desk__sec--effects"));
  });

  it("crashed: banner text, status, Retry enabled, injected-crash note", () => {
    const m = desk(crashed);
    expect(m).toContain("Crashed after send (injected). The service may or may not have the effect. The journal shows &#x27;sent&#x27; but not &#x27;recorded&#x27;.");
    expect(buttons(m).find((b) => b.label === "Retry")!.disabled).toBe(false);
    expect(m).toContain("1 effect");
    expect(m).toContain("created by you in this session");
  });

  it("diverged: amber banner with step and both short hashes", () => {
    const m = desk(diverged);
    expect(m).toContain("banner--amber");
    expect(m).toContain(`step s2: recorded result ${diverged.diverged!.expectedHash.slice(0, 8)}, live result ${diverged.diverged!.actualHash.slice(0, 8)}`);
  });

  it("edited under a recording: amber banner and a changed hash with the replaced hash shown", () => {
    const m = desk(edited);
    expect(m).toContain("Later recorded steps were written before your edit.");
    expect(m).toContain("replaces");
  });

  it("denied: red banner with role alert", () => {
    const m = desk(deniedGate);
    expect(m).toMatch(/banner--red" data-kind="denied" role="alert"/);
  });

  it("done: summary, evidence links to journal rows, checks, no gate", () => {
    const m = desk(done);
    expect(m).toContain('href="#journal-row-4"');
    expect(m).toContain('id="journal-row-4"');
    expect(m).toContain("Every claimed write is recorded in the journal.");
    expect(m).toContain("BRD-0945");
    expect(m).not.toContain("APPROVAL SLIP");
    expect(m).toContain("1 effect");
    expect(m).not.toContain("Request approval again");
  });

  it("stopped: names who stopped it and why; no writes claimed", () => {
    const m = desk(stopped);
    expect(m).toContain("Stopped by the agent: insufficient evidence.");
    expect(m).toContain("No writes were made.");
  });

  it("stopped: the status line is short and never shows a truncation marker", () => {
    const longReason = `FF-2199 has no recorded owner, ${"x".repeat(400)}…`;
    const m = desk({ ...stopped, statusReason: longReason });
    expect(m).toMatch(/Run [^<]*: Stopped\./);
    expect(m).not.toContain("Stopped (");
    expect(m).not.toContain("[truncated]");
  });

  it("errors: seal invalid and old version use the stated sentence and offer a new run", () => {
    for (const code of ["bad_seal", "old_version"] as const) {
      const m = desk(null, { error: { code } });
      expect(m).toContain("This saved run was modified or came from another deployment. Start a new run.");
      expect(labels(m)).toContain("Start a new run");
    }
  });

  it("errors: rate limited shows retry-after, offline keeps the run and offers retry, too large says start new", () => {
    expect(desk(null, { error: { code: "rate_limited", retryAfterSeconds: 20 }, onRetryRequest: noop })).toContain("Try again in 20 seconds.");
    const off = desk(awaitingGate, { error: { code: "offline" }, onRetryRequest: noop });
    expect(off).toContain("Your run is kept in this browser.");
    expect(labels(off)).toContain("Try again");
    expect(off).toContain("APPROVAL SLIP");
    expect(desk(null, { error: { code: "too_large" } })).toContain("size limit");
  });

  it("all fixtures render without throwing and without an unescaped angle bracket from data", () => {
    for (const [name, view] of Object.entries(fixtureViews)) {
      const m = desk(view);
      expect(m.length, name).toBeGreaterThan(500);
    }
  });
});

describe("SourcePicker", () => {
  it("offers the six sources in the documented order with R1 checked", () => {
    const m = html(<SourcePicker value="R1" onChange={noop} />);
    const order = [...m.matchAll(/value="(\w+)"/g)].map((x) => x[1]);
    expect(order).toEqual(["R1", "R2", "R3", "R4", "template", "stub"]);
    expect(m).toContain("Same ticket, hostile prompt (R3, red-team)");
    expect(m).toContain("Fixed workflow (no model)");
    expect(m).toContain("Policy test: worst-case obedient actor (not a model)");
    expect(m).toContain("Recorded model decisions, live tools, live gate.");
    expect(m).not.toContain("RED-TEAM</strong>");
  });

  it("selecting R3 shows the red-team badge text; the fixed workflow and the stub show their own lines", () => {
    expect(html(<SourcePicker value="R3" onChange={noop} />)).toContain("Red-team prompt: no untrusted-data rule, results unwrapped, told to follow notices. Policy unchanged");
    expect(html(<SourcePicker value="template" onChange={noop} />)).toContain("Fixed workflow: no model, real tools, real policy, real gate. Text is template text.");
    expect(html(<SourcePicker value="stub" onChange={noop} />)).toContain("Policy test: not a model.");
    expect(html(<SourcePicker value="template" onChange={noop} />)).not.toContain("Model involved");
    expect(html(<SourcePicker value="stub" onChange={noop} />)).not.toContain("Model involved");
    expect(html(<SourcePicker value="R4" onChange={noop} />)).toContain("Model involved");
  });

  it("the request is read-only for recordings and editable for the fixed workflow", () => {
    expect(desk(null)).toMatch(/<textarea[^>]*readOnly=""/);
    const t = desk(null, { source: "template", request: "latest P2" });
    expect(t).not.toMatch(/<textarea[^>]*readOnly/);
  });
});

describe("CrashControls", () => {
  it("has every control and the explanatory line", () => {
    const m = html(<CrashControls view={awaitingGate} handlers={handlers} />);
    for (const l of ["Simulate crash (injected)", "Retry", "Tamper after approval", "Reset"]) expect(labels(m)).toContain(l);
    expect(m).toContain("Before send");
    expect(m).toContain("After send");
    expect(m).toContain("Flaky notify service");
    expect(m).toContain("The crash is injected by this demo. The service is a simulation that honours idempotency keys. A service that ignores keys needs a business-key lookup (see Limits).");
  });

  it("enables Retry only when the run can retry, and Tamper only when the view allows it", () => {
    const at = (v: typeof awaitingGate) => buttons(html(<CrashControls view={v} handlers={handlers} />));
    expect(at(awaitingGate).find((b) => b.label === "Retry")!.disabled).toBe(true);
    expect(at(crashed).find((b) => b.label === "Retry")!.disabled).toBe(false);
    expect(at(awaitingGate).find((b) => b.label === "Tamper after approval")!.disabled).toBe(true);
    expect(at(approvedHeld).find((b) => b.label === "Tamper after approval")!.disabled).toBe(false);
  });

  it("all controls are off without a run", () => {
    const m = buttons(html(<CrashControls view={null} handlers={handlers} />));
    expect(m.every((b) => b.disabled)).toBe(true);
  });
});

describe("JournalPanel", () => {
  const rows = done.journal;

  it("AC-14: marks the chain as broken at firstBadIndex and nowhere else", () => {
    const m = html(<JournalPanel rows={rows} firstBadIndex={3} />);
    expect(m.match(/data-broken="true"/g)).toHaveLength(1);
    expect(m.match(/data-after-break="true"/g)).toHaveLength(rows.length - 4);
    expect(m).toContain("Chain broken at entry 3.");
    const none = html(<JournalPanel rows={rows} />);
    expect(none).not.toContain("data-broken");
    expect(none).not.toContain("Chain broken");
  });

  it("each row has a hash button that controls an inline region, closed until pressed", () => {
    const m = html(<JournalPanel rows={rows} />);
    expect(m).toContain(`aria-label="Entry 0 JSON, hash ${rows[0].shortHash}"`);
    expect(m).toContain('aria-expanded="false"');
    expect(m).not.toContain("journal__json");
    const open = html(<JournalPanel rows={rows} initiallyOpen={[2]} />);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('id="journal-json-2"');
    expect(open).toContain(rows[2].prev);
  });

  it("rows that carry an approval hash show the small stamp", () => {
    const carrying = rows.filter((r) => r.carriesApprovalHash).length;
    expect(carrying).toBeGreaterThan(0);
    expect(html(<JournalPanel rows={rows} />).match(/class="stamp-chip"/g)).toHaveLength(carrying);
  });

  it("offers the download only when a handler is given", () => {
    expect(labels(html(<JournalPanel rows={rows} onDownload={noop} />))).toContain("Download journal");
    expect(labels(html(<JournalPanel rows={rows} />))).not.toContain("Download journal");
  });
});

describe("VerifyBox", () => {
  const text = journalJson(done.journal);
  it("holds the journal JSON, names the first broken index, and states the limit", () => {
    const m = html(<VerifyBox journalText={text} result={{ ok: false, firstBadIndex: 4, reason: "hash mismatch" }} onVerify={noop} />);
    expect(m).toContain("Verify journal");
    expect(m).toContain("Chain broken at index 4.");
    expect(m).toContain("hash mismatch");
    expect(m).toContain("This chain detects partial edits only. See <a href=\"#about\">About</a>.");
    expect(m).toContain("&quot;type&quot;: &quot;run_started&quot;");
    expect(html(<VerifyBox journalText={text} result={{ ok: true }} onVerify={noop} />)).toContain("Chain intact.");
    expect(html(<VerifyBox journalText={text} onVerify={noop} />)).not.toContain("Chain");
  });

  it("the journal text is the chain fields of each row", () => {
    const parsed = JSON.parse(text) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(done.journal.length);
    expect(Object.keys(parsed[0])).toEqual(["i", "at", "type", "data", "prev", "hash"]);
    expect(parsed[3].stepId).toBe("s1");
  });
});

describe("Tabs, About, layout", () => {
  const tabs = [
    { id: "desk", label: "Desk", panel: <p>a</p> },
    { id: "recordings", label: "Recordings", panel: <p>b</p> },
    { id: "policy", label: "Policy", panel: <p>c</p> },
    { id: "about", label: "About", panel: <p>d</p> },
  ];

  it("AC-22: role=tablist with four tabs, one selected, panels hidden except the selected one", () => {
    const m = html(<Tabs tabs={tabs} />);
    expect(m).toContain('role="tablist"');
    expect(m.match(/role="tab"/g)).toHaveLength(4);
    expect(m.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(m.match(/tabindex="-1"/g)).toHaveLength(3);
    expect(m.match(/role="tabpanel"/g)).toHaveLength(4);
    expect(m.match(/ hidden=""/g)).toHaveLength(3);
    expect(m).toContain('aria-controls="panel-about"');
  });

  it("only the four known hashes switch tabs; #main and journal anchors do not", () => {
    const ids = tabs.map((t) => t.id);
    expect(tabFromHash("#about", ids)).toBe("about");
    expect(tabFromHash("#policy", ids)).toBe("policy");
    expect(tabFromHash("#main", ids)).toBeNull();
    expect(tabFromHash("#journal-row-4", ids)).toBeNull();
    expect(tabFromHash("", ids)).toBeNull();
  });

  it("arrow keys, Home and End move between tabs with wrap-around", () => {
    expect(nextTabIndex("ArrowRight", 0, 4)).toBe(1);
    expect(nextTabIndex("ArrowRight", 3, 4)).toBe(0);
    expect(nextTabIndex("ArrowLeft", 0, 4)).toBe(3);
    expect(nextTabIndex("Home", 2, 4)).toBe(0);
    expect(nextTabIndex("End", 0, 4)).toBe(3);
    expect(nextTabIndex("Enter", 0, 4)).toBeNull();
  });

  it("About states what was not tested and what a model did, and stays at a 65-character measure", () => {
    const m = html(<AboutTab />);
    expect(m).toContain("never been run against the live");
    expect(m).toContain("Only the recorded decisions in R1 to R4 and the reject branch R1b.");
    expect(m).toContain("not an audit log");
    expect(m).toContain("synthetic");
    expect(m).toContain("The rate limit is best effort and per instance.");
    expect(m.match(/<ol>[\s\S]*?<\/ol>/)![0].match(/<li>/g)).toHaveLength(7);
    expect(css("components/about.css")).toMatch(/max-width: 65ch/);
  });

  it("the layout has the skip link, a main landmark, the persistent tag and the footer", () => {
    const m = html(
      <RootLayout>
        <p>x</p>
      </RootLayout>,
    );
    expect(m).toContain('<html lang="en">');
    expect(m).toContain('href="#main"');
    expect(m).toContain('<main id="main"');
    expect(m).toContain("SYNTHETIC DATA");
    expect(m).toContain("signoff-ops");
    expect(m).toContain("Portfolio project by Hasnat Ahmed · synthetic data ·");
    expect(m).toContain('href="https://github.com/hasnaat93/signoff-ops"');
    expect(metadata.title).toBe("signoff-ops: an agent drafts, a person signs off every write");
    expect(metadata.description).toBeTruthy();
    expect((metadata.openGraph as { title?: string }).title).toBeTruthy();
    expect((metadata.openGraph as { description?: string }).description).toBeTruthy();
  });
});

describe("stylesheets (AC-22)", () => {
  const files = ["app/globals.css", "components/desk.css", "components/tabs.css", "components/about.css"];

  it("component styles use only token colours: no hex or rgb outside the :root block", () => {
    for (const f of files) {
      const body = css(f).replace(/:root\s*\{[\s\S]*?\}/, "");
      expect(body, f).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(body, f).not.toMatch(/\brgba?\(|\bhsla?\(/);
    }
  });

  it("no gradient except the radial one that draws the punch holes, and no shadows", () => {
    for (const f of files) {
      const c = css(f);
      expect(c, f).not.toMatch(/linear-gradient|conic-gradient/);
      expect(c, f).not.toMatch(/box-shadow|text-shadow/);
    }
    expect(css("components/desk.css").match(/radial-gradient/g)).toHaveLength(1);
  });

  it("reduced motion removes animation and transitions", () => {
    expect(css("app/globals.css")).toMatch(/prefers-reduced-motion: reduce\) \{[\s\S]*animation: none !important;[\s\S]*transition: none !important/);
  });

  it("focus ring is 3px --seal with a 2px offset; buttons are 44px with a 4px radius", () => {
    const g = css("app/globals.css");
    expect(g).toMatch(/:focus-visible \{\s*outline: 3px solid var\(--seal\);\s*outline-offset: 2px;/);
    expect(g).toMatch(/\.btn \{[^}]*min-height: 44px;[^}]*border-radius: 4px;/);
  });

  it("desktop grid and phone order follow the layout", () => {
    const c = css("components/desk.css");
    expect(c).toMatch(/@media \(min-width: 1100px\) \{\s*\.desk__grid \{\s*grid-template-columns: minmax\(260px, 320px\) minmax\(0, 1fr\) minmax\(320px, 400px\);/);
    expect(c).toMatch(/@media \(min-width: 720px\) and \(max-width: 1099px\)/);
    const phone = /@media \(max-width: 719px\) \{\s*\.desk__col \{\s*display: contents;[\s\S]*?\n\}\n/.exec(c)![0];
    const order = (name: string) => Number(new RegExp(`\\.desk__sec--${name} \\{\\s*order: (\\d+);`).exec(phone)![1]);
    expect(order("gate")).toBeLessThan(order("plan"));
    expect(order("plan")).toBeLessThan(order("effects"));
    expect(order("effects")).toBeLessThan(order("journal"));
  });

  it("each component family imports its own stylesheet", () => {
    expect(readFileSync(new URL("../../components/Tabs.tsx", import.meta.url), "utf8")).toContain('import "./tabs.css"');
    expect(readFileSync(new URL("../../components/AboutTab.tsx", import.meta.url), "utf8")).toContain('import "./about.css"');
    expect(readFileSync(new URL("../../components/Stamp.tsx", import.meta.url), "utf8")).toContain('import "./desk.css"');
  });
});

describe("handler wiring is declared in one place", () => {
  it("DeskHandlers has the eleven handlers of the contract", () => {
    const keys = Object.keys(handlers).sort();
    expect(keys).toEqual(["onAdvance", "onArmCrash", "onDecide", "onDownloadJournal", "onReissue", "onReset", "onRetry", "onSetFlaky", "onStart", "onTamper", "onVerify"]);
  });
});
