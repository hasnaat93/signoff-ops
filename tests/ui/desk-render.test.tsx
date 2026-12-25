import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Desk } from "../../components/Desk.tsx";
import { DeskView } from "../../components/DeskView.tsx";
import type { DeskHandlers } from "../../components/types.ts";
import { awaitingGate, crashed } from "./fixtures.ts";

const ALL = [
  { id: "R1" },
  { id: "R2" },
  { id: "R3" },
  { id: "R4" },
] as const;

const textarea = (m: string) => /<textarea[^>]*id="desk-request"[^>]*>/.exec(m)?.[0] ?? "";
/** The value of the checked source radio (attribute order does not matter). */
const pickedSource = (m: string) => {
  const tag = (m.match(/<input[^>]*name="desk-source"[^>]*>/g) ?? []).find((t) => /\schecked=""/.test(t));
  return /value="([^"]+)"/.exec(tag ?? "")?.[1];
};

describe("Desk container, first screen (static render, no round trip)", () => {
  it("AC-22: renders the Run button, the source picker, the request box and the model line without calling the server", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const m = renderToStaticMarkup(<Desk recordings={[...ALL]} />);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(m).toMatch(/<button[^>]*>Run<\/button>/);
      expect(m).toContain("No run yet. Press Run.");
      expect(m).toContain("Triage with two approvals (R1)");
      expect(m).toContain("Injected instruction in a ticket (R2)");
      expect(m).toContain("Same ticket, hostile prompt (R3, red-team)");
      expect(m).toContain("Unowned component, write nothing (R4)");
      expect(m).toContain("Fixed workflow (no model)");
      expect(m).toContain("Policy test: worst-case obedient actor (not a model)");
      expect(m).toContain("Model involved: only the recorded decisions in R1 to R4 and the reject branch R1b");
      expect(m).toContain("Not model: tools, validator, policy, gate, hashes, keys, journal, everything you do here.");
      expect(m).toContain("Recorded model decisions, live tools, live gate.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the default source is Recorded R1 and its request box is read-only", () => {
    const m = renderToStaticMarkup(<Desk recordings={[...ALL]} />);
    expect(pickedSource(m)).toBe("R1");
    const box = textarea(m);
    expect(box).toMatch(/readOnly=""|readonly=""/i);
    expect(m).toContain("Request (fixed for this recording)");
    expect(m).toContain("Triage the latest open P1 or P2 issue");
  });

  it("without R1 the default is the fixed workflow, whose request box is editable", () => {
    const m = renderToStaticMarkup(<Desk recordings={[]} />);
    expect(pickedSource(m)).toBe("template");
    expect(textarea(m)).not.toMatch(/readOnly|readonly/i);
    expect(m).toContain("latest P2");
    expect(m).toContain("Fixed workflow: no model, real tools, real policy, real gate. Text is template text.");
  });

  it("offers only the recordings the build has", () => {
    const m = renderToStaticMarkup(<Desk recordings={[ALL[0], ALL[2]]} />);
    expect(m).toContain('data-source="R1"');
    expect(m).toContain('data-source="R3"');
    expect(m).not.toContain('data-source="R2"');
    expect(m).not.toContain('data-source="R4"');
    expect(m).toContain('data-source="template"');
    expect(m).toContain('data-source="stub"');
  });

  it("starts with every run control inert: nothing to continue, no gate, no error", () => {
    const m = renderToStaticMarkup(<Desk recordings={[...ALL]} />);
    expect(m).not.toContain("role=\"alert\"");
    expect(m).not.toContain("APPROVAL SLIP");
    expect(m).not.toContain(">Continue<");
    expect(m).toMatch(/<button[^>]*disabled=""[^>]*>Simulate crash \(injected\)<\/button>/);
  });
});

const noop = () => {};
const handlers: DeskHandlers = {
  onStart: noop, onAdvance: noop, onDecide: noop, onReissue: noop, onArmCrash: noop, onRetry: noop,
  onTamper: noop, onSetFlaky: noop, onReset: noop, onDownloadJournal: noop, onVerify: noop,
};
const view = (extra: Partial<Parameters<typeof DeskView>[0]>) =>
  renderToStaticMarkup(<DeskView view={awaitingGate} handlers={handlers} source="R1" request="r" onSourceChange={noop} onRequestChange={noop} {...extra} />);

describe("DeskView additions used by the container", () => {
  it("shows the fallback notice as plain text", () => {
    const m = view({ notice: "No recording. <b>Showing</b> the fixed workflow." });
    expect(m).toContain('data-notice="fallback"');
    expect(m).toContain("&lt;b&gt;Showing&lt;/b&gt;");
    expect(m).not.toContain("<b>Showing");
    expect(view({ notice: null })).not.toContain("data-notice");
  });

  it("AC-22: while a request runs, the polite status line says what is happening and the buttons are disabled", () => {
    const m = view({ busy: true, busyMessage: "Sending after approval..." });
    expect(m).toMatch(/class="desk__status" role="status" aria-live="polite"[^>]*>[\s\S]*Sending after approval\.\.\./);
    expect(m).toMatch(/<button[^>]*disabled=""[^>]*>Approve<\/button>/);
    expect(m).toMatch(/<button[^>]*disabled=""[^>]*>Run again<\/button>/);
  });

  it("announces a gate and an injected crash in the status line", () => {
    expect(view({})).toContain("Awaiting approval");
    const m = view({ view: crashed });
    expect(m).toContain("Crashed (injected). injected crash after send.");
    const line = /class="desk__status"[^>]*>([\s\S]*?)<\/p>/.exec(m)?.[1] ?? "";
    expect(line).not.toContain("..");
  });

  it("filters the picker with `available` but never hides the selected option", () => {
    const m = view({ available: ["template", "stub"], source: "R2" });
    expect(m).toContain('data-source="R2"');
    expect(m).not.toContain('data-source="R4"');
  });
});
