/** Shared response helpers for the route handlers (plan 3.4a). Every response is JSON and `no-store`. */
import { API_ERROR_STATUS, MAX_BODY_BYTES } from "../domain/api.ts";
import type { ApiError, ApiErrorCode } from "../domain/api.ts";
import { checkRequest } from "./guard.ts";
import type { GuardResult } from "./guard.ts";

export function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function errorResponse(code: ApiErrorCode, message: string, extra?: { retryAfterSeconds?: number }): Response {
  const body: ApiError = { error: { code, message, ...(extra?.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: extra.retryAfterSeconds }) } };
  const headers = extra?.retryAfterSeconds === undefined ? undefined : { "retry-after": String(extra.retryAfterSeconds) };
  return jsonResponse(API_ERROR_STATUS[code], body, headers);
}

/** Turns a failed GuardResult into the response the route returns. */
export function guardResponse(g: GuardResult): Response {
  return errorResponse(g.code ?? "bad_request", g.message ?? "The request was refused.", g.retryAfterSeconds === undefined ? undefined : { retryAfterSeconds: g.retryAfterSeconds });
}

/**
 * Reads the body as text and stops at the body cap, so a chunked upload without a Content-Length cannot be buffered
 * whole. Returns null when the body is over the cap.
 */
export async function readBodyText(req: Request): Promise<string | null> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The common start of every handler: header checks and the rate limit first (one token), then the capped body read and
 * the body checks. Call `checkRequest` once per request only (it takes a rate-limit token each time), so this does the
 * header-only pass for GET and the full pass for POST, never both.
 * @returns `{res}` to return as is, or `{json}` with the parsed body (undefined for GET).
 */
export async function guardAndRead(req: Request): Promise<{ res: Response } | { json: unknown }> {
  if (req.method !== "POST") {
    const g = checkRequest(req, null);
    return g.ok ? { json: undefined } : { res: guardResponse(g) };
  }
  // Refuse on the declared length before reading anything.
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { res: guardResponse(checkRequest(req, null)) };
  const text = await readBodyText(req);
  if (text === null) return { res: errorResponse("too_large", `The request body is larger than ${MAX_BODY_BYTES} bytes.`) };
  const g = checkRequest(req, text);
  return g.ok ? { json: g.json } : { res: guardResponse(g) };
}
