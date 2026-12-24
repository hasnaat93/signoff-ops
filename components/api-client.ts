/**
 * Typed fetch wrapper for POST /api/run and POST /api/verify, used by the Desk container.
 * No DOM, no React: every function takes the fetch implementation as an argument so tests can mock it.
 * Types only from src/: the server's zod schemas must not reach the browser bundle.
 */
import type { ApiErrorCode, RunAction, VerifyResponse } from "../src/domain/api.ts";
import type { RunResponse, RunView } from "../src/domain/view.ts";
import type { DeskError, VerifyResult } from "./types.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type RunResult = { ok: true; response: RunResponse } | { ok: false; error: DeskError; status?: number };
export type VerifyCall = { ok: true; result: VerifyResult } | { ok: false; error: DeskError; status?: number };

export const RUN_URL = "/api/run";
export const VERIFY_URL = "/api/verify";
/** The route has maxDuration 15 s; wait a little longer before giving up. */
export const REQUEST_TIMEOUT_MS = 25_000;

const KNOWN_CODES: readonly ApiErrorCode[] = [
  "bad_request",
  "bad_seal",
  "old_version",
  "too_large",
  "rate_limited",
  "not_configured",
  "forbidden_origin",
  "unsupported_media_type",
  "internal",
];

function isKnownCode(code: unknown): code is ApiErrorCode {
  return typeof code === "string" && (KNOWN_CODES as readonly string[]).includes(code);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.ceil(n);
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Maps a failed HTTP answer to the error the Desk shows.
 *  - A body `{error:{code,message}}` with a known code is used as is. The server's `retryAfterSeconds` wins over the header.
 *  - A 400 with another code is an engine refusal (for example `not_awaiting`): shown as `bad_request` with the server's message.
 *  - Without a usable body the status decides, but only for statuses that mean one thing (413, 429). Anything else is `internal`.
 */
export function mapHttpError(status: number, body: unknown, retryAfterHeader?: string | null): DeskError {
  const fromHeader = parseRetryAfter(retryAfterHeader);
  const err = isObject(body) && isObject(body.error) ? body.error : undefined;
  const message = err && typeof err.message === "string" && err.message !== "" ? err.message : undefined;
  if (err && isKnownCode(err.code)) {
    const code = err.code;
    const fromBody = typeof err.retryAfterSeconds === "number" && Number.isFinite(err.retryAfterSeconds) ? err.retryAfterSeconds : undefined;
    const retry = code === "rate_limited" ? (fromBody ?? fromHeader) : undefined;
    return { code, ...(message === undefined ? {} : { message }), ...(retry === undefined ? {} : { retryAfterSeconds: retry }) };
  }
  if (err && typeof err.code === "string" && status === 400) {
    return { code: "bad_request", message: message ?? err.code };
  }
  if (status === 413) return { code: "too_large", ...(message === undefined ? {} : { message }) };
  if (status === 429) return { code: "rate_limited", ...(fromHeader === undefined ? {} : { retryAfterSeconds: fromHeader }) };
  return { code: "internal", message: message ?? `The server answered with status ${status}.` };
}

/** Shape check for a successful /api/run answer. It guards the renderer, it does not replace the server's checks. */
export function isRunResponse(value: unknown): value is RunResponse {
  if (!isObject(value) || typeof value.sealed !== "string" || value.sealed === "") return false;
  return looksLikeView(value.view);
}

export function looksLikeView(value: unknown): value is RunView {
  if (!isObject(value)) return false;
  return (
    typeof value.runId === "string" &&
    typeof value.status === "string" &&
    typeof value.sourceLabel === "string" &&
    Array.isArray(value.plan) &&
    Array.isArray(value.steps) &&
    Array.isArray(value.approvals) &&
    Array.isArray(value.effects) &&
    Array.isArray(value.journal) &&
    Array.isArray(value.banners) &&
    isObject(value.effectCounts) &&
    isObject(value.can) &&
    isObject(value.crash) &&
    isObject(value.limits)
  );
}

function defaultFetch(): FetchLike {
  return (input, init) => globalThis.fetch(input, init);
}

interface Raw {
  status: number;
  ok: boolean;
  body: unknown;
  retryAfter: string | null;
}

async function send(url: string, payload: unknown, fetchImpl: FetchLike, timeoutMs: number): Promise<{ raw: Raw } | { error: DeskError }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    if (controller.signal.aborted) return { error: { code: "internal", message: "The server took too long to answer. Your run is kept. Try again." } };
    // fetch rejects with a TypeError when the network is down or the request never left the browser.
    return { error: { code: "offline" } };
  }
  try {
    const text = await res.text();
    clearTimeout(timer);
    return { raw: { status: res.status, ok: res.ok, body: text === "" ? undefined : tryJson(text), retryAfter: res.headers?.get?.("retry-after") ?? null } };
  } catch {
    clearTimeout(timer);
    if (controller.signal.aborted) return { error: { code: "internal", message: "The server took too long to answer. Your run is kept. Try again." } };
    return { error: { code: "offline" } };
  }
}

/** POST /api/run. `sealed` is the state blob the browser holds (omit it for `start`). Never throws. */
export async function postRun(action: RunAction, sealed: string | undefined, fetchImpl: FetchLike = defaultFetch(), timeoutMs = REQUEST_TIMEOUT_MS): Promise<RunResult> {
  const out = await send(RUN_URL, sealed === undefined ? { action } : { action, sealed }, fetchImpl, timeoutMs);
  if ("error" in out) return { ok: false, error: out.error };
  const { raw } = out;
  if (!raw.ok) return { ok: false, status: raw.status, error: mapHttpError(raw.status, raw.body, raw.retryAfter) };
  if (!isRunResponse(raw.body)) return { ok: false, status: raw.status, error: { code: "internal", message: "The server answered with something the Desk cannot show." } };
  return { ok: true, response: raw.body };
}

/** POST /api/verify with the journal array the visitor pasted. Never throws. */
export async function postVerify(journal: unknown[], fetchImpl: FetchLike = defaultFetch(), timeoutMs = REQUEST_TIMEOUT_MS): Promise<VerifyCall> {
  const out = await send(VERIFY_URL, { journal }, fetchImpl, timeoutMs);
  if ("error" in out) return { ok: false, error: out.error };
  const { raw } = out;
  if (!raw.ok) return { ok: false, status: raw.status, error: mapHttpError(raw.status, raw.body, raw.retryAfter) };
  const b = raw.body as Partial<VerifyResponse> | undefined;
  if (!isObject(b) || typeof b.ok !== "boolean") return { ok: false, status: raw.status, error: { code: "internal", message: "The server answered with something the Desk cannot show." } };
  const result: VerifyResult = { ok: b.ok };
  if (typeof b.firstBadIndex === "number") result.firstBadIndex = b.firstBadIndex;
  if (typeof b.reason === "string") result.reason = b.reason;
  return { ok: true, result };
}
