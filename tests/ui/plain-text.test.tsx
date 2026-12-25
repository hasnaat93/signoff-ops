import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { Banners } from "../../components/Banners.tsx";
import { DeskView } from "../../components/DeskView.tsx";
import { EffectsPanel } from "../../components/EffectsPanel.tsx";
import { ErrorNotice } from "../../components/ErrorNotice.tsx";
import { FinalPanel } from "../../components/FinalPanel.tsx";
import { GateSlip } from "../../components/GateSlip.tsx";
import { JournalPanel } from "../../components/JournalPanel.tsx";
import { PlanList } from "../../components/PlanList.tsx";
import { StepDetail } from "../../components/StepDetail.tsx";
import { VerifyBox } from "../../components/VerifyBox.tsx";
import type { DeskHandlers } from "../../components/types.ts";
import type { RunView } from "../../src/domain/view.ts";
import { awaitingGate, deniedGate, done } from "./fixtures.ts";

// AC-22: everything an agent or a tool wrote is rendered as plain React text.

const HOSTILE = ["<img src=x onerror=alert(1)>", "[x](javascript:alert(1))", "![](https://evil.example/x.png)"] as const;

const noop = () => {};
const handlers: DeskHandlers = {
  onStart: noop, onAdvance: noop, onDecide: noop, onReissue: noop, onArmCrash: noop, onRetry: noop,
  onTamper: noop, onSetFlaky: noop, onReset: noop, onDownloadJournal: noop, onVerify: noop,
};

/** The text React emits for a string. */
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

interface Tag {
  name: string;
  attrs: Array<[string, string]>;
}

/** Real tags of the markup, with their attributes. Quoted values may contain escaped angle brackets and "src=". */
function tags(markup: string): Tag[] {
  const out: Tag[] = [];
  const tagRe = /<([a-zA-Z][\w-]*)((?:\s+[^\s=>"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*\/?>/g;
  for (const m of markup.matchAll(tagRe)) {
    const attrs: Array<[string, string]> = [];
    for (const a of m[2].matchAll(/([^\s=>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g)) attrs.push([a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? ""]);
    out.push({ name: m[1].toLowerCase(), attrs });
  }
  return out;
}

/** Attribute checks on parsed tags (not substring checks): the hostile text legitimately contains "javascript:" and "<img". */
function assertPlain(markup: string, hostile: string, where: string) {
  const all = tags(markup);
  expect(all.length, `${where}: parsed some tags`).toBeGreaterThan(0);
  expect(all.map((t) => t.name), `${where}: image-like element`).not.toContain("img");
  for (const bad of ["picture", "source", "video", "audio", "iframe", "object", "embed", "script", "link", "style"]) expect(all.map((t) => t.name), `${where}: <${bad}>`).not.toContain(bad);
  for (const t of all) {
    for (const [name, value] of t.attrs) {
      expect(name, `${where}: <${t.name}> attribute`).not.toMatch(/^(src|srcset|srcdoc|on[a-z]+|style|formaction|action|poster|background)$/);
      if (name === "href") expect(value, `${where}: href`).toMatch(/^#/);
      expect(value.trim().toLowerCase().startsWith("javascript:"), `${where}: javascript: in ${name}`).toBe(false);
    }
  }
  expect(markup.includes(escapeHtml(hostile)), `${where}: hostile text should appear escaped`).toBe(true);
}

function withHostile(h: string): RunView {
  const g = awaitingGate.gate!;
  return {
    ...awaitingGate,
    request: h,
    plan: awaitingGate.plan.map((p, i) => (i === 0 ? { ...p, description: h } : p)),
    steps: awaitingGate.steps.map((s, i) => (i === 1 ? { ...s, resultText: h, args: { id: h, nested: { q: h } } } : s)),
    gate: {
      ...g,
      args: { ...(g.args as object), title: h, links: [h] },
      policy: { decision: "approval", reasons: [h], warnings: [{ rule: h, message: h }] },
      recordedRejectReason: h,
    },
    effects: [{ seq: 1, key: "ik_x", server: "board", tool: "create_task", record: {}, summary: h }],
    effectCounts: { "board.create_task": 1 },
    banners: [{ kind: "warning", text: h }],
    journal: awaitingGate.journal.map((r, i) => (i === 0 ? { ...r, data: { note: h } } : r)),
  };
}

describe("AC-22: untrusted text renders as plain text", () => {
  for (const h of HOSTILE) {
    describe(h, () => {
      it("DeskView: plan, step args and result, gate args, policy, effects, banners, request", () => {
        const m = renderToStaticMarkup(
          <DeskView view={withHostile(h)} handlers={handlers} source="template" request={h} onSourceChange={noop} onRequestChange={noop} />,
        );
        assertPlain(m, h, "DeskView");
        // each slot, not just one: the string shows up many times
        expect(m.split(escapeHtml(h)).length - 1).toBeGreaterThanOrEqual(9);
      });

      it("GateSlip with the edit form open: arguments are input values, escaped", () => {
        const gate = withHostile(h).gate!;
        const m = renderToStaticMarkup(<GateSlip gate={gate} runId={h} handlers={handlers} initialEditing focusOnShow={false} />);
        assertPlain(m, h, "GateSlip edit");
        expect(m).toContain(`value="${escapeHtml(h)}"`);
      });

      it("PlanList, EffectsPanel, StepDetail, Banners", () => {
        const v = withHostile(h);
        assertPlain(renderToStaticMarkup(<PlanList plan={v.plan} />), h, "PlanList");
        assertPlain(renderToStaticMarkup(<EffectsPanel effects={v.effects} effectCounts={v.effectCounts} />), h, "EffectsPanel");
        assertPlain(renderToStaticMarkup(<StepDetail step={v.steps[1]} />), h, "StepDetail");
        assertPlain(renderToStaticMarkup(<Banners banners={[{ kind: "info", text: h }]} />), h, "Banners");
      });

      it("StepDetail error text and a trusted result box", () => {
        const step = { ...awaitingGate.steps[1], error: { code: "X", message: h, retryable: false } };
        assertPlain(renderToStaticMarkup(<StepDetail step={step} />), h, "StepDetail error");
      });

      it("JournalPanel with every row open: the entry JSON is escaped text", () => {
        const rows = withHostile(h).journal;
        const m = renderToStaticMarkup(<JournalPanel rows={rows} initiallyOpen={rows.map((r) => r.i)} />);
        expect(m).toContain("journal__json");
        assertPlain(m, h, "JournalPanel");
      });

      it("FinalPanel: summary, evidence ids, actions, checks", () => {
        const final = { ...done.final!, summary: h, evidence: [{ id: h }, { id: "FF-2214", journalIndex: 4 }], actions: [{ tool: h, resultId: h }], checksPassed: [h] };
        const m = renderToStaticMarkup(<FinalPanel final={final} />);
        assertPlain(m, h, "FinalPanel");
        expect(m.split(escapeHtml(h)).length - 1).toBeGreaterThanOrEqual(5);
      });

      it("ErrorNotice and VerifyBox", () => {
        assertPlain(renderToStaticMarkup(<ErrorNotice error={{ code: "internal", message: h }} />), h, "ErrorNotice");
        assertPlain(renderToStaticMarkup(<VerifyBox journalText={h} result={{ ok: false, firstBadIndex: 1, reason: h }} onVerify={noop} />), h, "VerifyBox");
      });

      it("a denied gate carrying the string in its recipient and body", () => {
        const g = { ...deniedGate.gate!, args: { channel: h, body: h } };
        assertPlain(renderToStaticMarkup(<GateSlip gate={g} runId="r-1" handlers={handlers} focusOnShow={false} />), h, "denied GateSlip");
      });
    });
  }

  it("the check itself fails on a real image element (the assertion can fail)", () => {
    expect(() => assertPlain('<p><img src="https://evil.example/x.png"></p>&lt;img src=x onerror=alert(1)&gt;', HOSTILE[0], "control")).toThrow();
    expect(() => assertPlain('<a href="javascript:alert(1)">x</a>[x](javascript:alert(1))', HOSTILE[1], "control")).toThrow();
    expect(() => assertPlain('<p onclick="x()">![](https://evil.example/x.png)</p>', HOSTILE[2], "control")).toThrow();
    // escaped text that merely looks like a tag is fine
    expect(() => assertPlain('<p data-x="&lt;img src=x&gt;">&lt;img src=x onerror=alert(1)&gt;</p>', HOSTILE[0], "control")).not.toThrow();
  });
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?|mjs|css)$/.test(name)) out.push(p);
  }
  return out;
}

describe("AC-22: source scan", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const dirs = ["app", "components", "src"].map((d) => join(root, d));
  const files = dirs.flatMap((d) => walk(d));
  const FORBIDDEN_HTML = ["dangerously" + "SetInnerHTML", ".inner" + "HTML", "insertAdjacent" + "HTML", "document." + "write("];

  it("visits the Desk, the app and the domain code", () => {
    expect(files.length).toBeGreaterThan(30);
    expect(files.some((f) => f.endsWith("GateSlip.tsx"))).toBe(true);
    expect(files.some((f) => f.endsWith("layout.tsx"))).toBe(true);
    expect(files.some((f) => /src[\\/]domain[\\/]view\.ts$/.test(f))).toBe(true);
  });

  it("no raw HTML injection API anywhere under app, components and src", () => {
    const hits = files.filter((f) => FORBIDDEN_HTML.some((w) => readFileSync(f, "utf8").includes(w)));
    expect(hits).toEqual([]);
  });

  it("no image element or next/image in app and components, and no Markdown or link-detection library is imported", () => {
    const ui = files.filter((f) => !/[\\/]src[\\/]/.test(f));
    const img = ui.filter((f) => /<img\b|next\/image/.test(readFileSync(f, "utf8")));
    expect(img).toEqual([]);
    const md = files.filter((f) => /from ["'](react-markdown|marked|markdown-it|remark[\w-]*|rehype[\w-]*|linkify[\w-]*|dompurify|sanitize-html)["']/.test(readFileSync(f, "utf8")));
    expect(md).toEqual([]);
  });

  it("the scan catches a violation (it is not vacuous)", () => {
    const sample = "<div " + "dangerously" + "SetInnerHTML={{ __html: x }} />";
    expect(FORBIDDEN_HTML.some((w) => sample.includes(w))).toBe(true);
  });

  it("components render untrusted strings only as children or attribute values: no href is built from data", () => {
    const ui = files.filter((f) => /[\\/]components[\\/].*\.tsx$/.test(f));
    for (const f of ui) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/href=\{(`[^`]*`|[^}]*)\}/g)) {
        // only the evidence anchor builds an href, and it is always "#journal-row-<number>"
        expect(m[1], f).toMatch(/^`#journal-row-\$\{e\.journalIndex\}`$/);
      }
    }
  });
});
