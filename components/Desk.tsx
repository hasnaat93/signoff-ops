"use client";

/**
 * PLACEHOLDER container. It renders the presentational DeskView over fixture data so the page works and can be
 * checked in a browser. The data-wiring work order replaces this file with the live container (sessionStorage,
 * POST /api/run). Nothing here calls the server.
 */
import { useState } from "react";
import { DeskView } from "./DeskView.tsx";
import { SOURCE_OPTIONS, DEFAULT_SOURCE, sourceOption } from "./sources.ts";
import type { DeskError, DeskHandlers, SourceOptionId, VerifyResult } from "./types.ts";
import { FIXTURE_LABELS, FIXTURE_NAMES, errorFixtures, fixtureViews } from "../tests/ui/fixtures.ts";
import type { FixtureName } from "../tests/ui/fixtures.ts";

type PreviewState = "empty" | "loading" | FixtureName | `error:${string}`;

const PREVIEW_OPTIONS: Array<{ id: PreviewState; label: string }> = [
  { id: "empty", label: "No run yet" },
  { id: "loading", label: "Loading" },
  ...FIXTURE_NAMES.map((n) => ({ id: n as PreviewState, label: FIXTURE_LABELS[n] })),
  ...Object.keys(errorFixtures).map((k) => ({ id: `error:${k}` as PreviewState, label: `Error: ${k.replace("_", " ")}` })),
];

export function Desk() {
  const [preview, setPreview] = useState<PreviewState>("awaitingGate");
  const [touched, setTouched] = useState(false);
  const [source, setSource] = useState<SourceOptionId>(DEFAULT_SOURCE);
  const [request, setRequest] = useState(sourceOption(DEFAULT_SOURCE).request);
  const [last, setLast] = useState<string>("");
  const [verify, setVerify] = useState<VerifyResult | null>(null);

  const say = (text: string) => setLast(`${text} (preview only: this build has no server wiring yet)`);
  const handlers: DeskHandlers = {
    onStart: (choice, req) => say(`Run pressed: ${choice.recordedId ?? choice.source}, request "${req.slice(0, 40)}"`),
    onAdvance: () => say("Continue pressed"),
    onDecide: (stepId, decision, args, reason, hold) =>
      say(`${decision}${hold ? " and hold" : ""} pressed for ${stepId}${args ? ` with ${Object.keys(args).length} arguments` : ""}${reason ? `, reason "${reason}"` : ""}`),
    onReissue: (stepId) => say(`Request approval again pressed for ${stepId}`),
    onArmCrash: (point) => say(`Simulate crash pressed: ${point}`),
    onRetry: () => say("Retry pressed"),
    onTamper: (stepId) => say(`Tamper pressed for ${stepId}`),
    onSetFlaky: (tool, n) => say(`Flaky toggle: ${tool} fails first ${n}`),
    onReset: () => say("Reset pressed"),
    onDownloadJournal: () => say("Download journal pressed"),
    onVerify: (text) => {
      say(`Verify pressed (${text.length} characters)`);
      setVerify({ ok: true });
    },
  };

  const view = preview === "empty" || preview === "loading" ? null : preview.startsWith("error:") ? fixtureViews.awaitingGate : fixtureViews[preview as FixtureName];
  const error: DeskError | null = preview.startsWith("error:") ? (errorFixtures[preview.slice(6)] ?? null) : null;

  return (
    <div className="desk-preview">
      <div className="preview-note">
        <label htmlFor="preview-state" className="field__label">
          Fixture preview, not a live run
        </label>
        <select id="preview-state" value={preview} onChange={(e) => { setPreview(e.target.value as PreviewState); setTouched(true); setLast(""); }}>
          {PREVIEW_OPTIONS.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
        <p className="muted preview-note__text" role="status">
          This page shows sample data so the layout can be checked. {last}
        </p>
      </div>
      <DeskView
        view={view}
        handlers={handlers}
        source={source}
        request={request}
        onSourceChange={(id) => {
          setSource(id);
          setRequest(SOURCE_OPTIONS.find((o) => o.id === id)?.request ?? "");
        }}
        onRequestChange={setRequest}
        verifyResult={verify}
        loading={preview === "loading"}
        error={error}
        focusGate={touched}
      />
    </div>
  );
}
