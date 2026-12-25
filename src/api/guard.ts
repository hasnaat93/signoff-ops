/**
 * Abuse caps (AC-24): body 256 KB -> 413, depth 8 / probe args 4 KB -> 400, per-instance rate limit -> 429,
 * same-origin check -> 403, JSON content type -> 415.
 *
 * Nothing in this file runs a regular expression, so no request string (up to the body cap) can reach a regex through
 * the guard. The handlers call assertStringCaps on parsed input before they run any pattern (policy, redaction).
 * No handler code lives here: the route handlers call checkRequest first and turn a failed GuardResult into a response.
 */
import { API_ERROR_STATUS, MAX_BODY_BYTES, MAX_JSON_DEPTH, MAX_PROBE_ARGS_BYTES, RATE_LIMIT_PER_MINUTE } from "../domain/api.ts";
import type { ApiErrorCode } from "../domain/api.ts";

export interface GuardResult {
  ok: boolean;
  status?: number;
  code?: ApiErrorCode;
  message?: string;
  retryAfterSeconds?: number;
  /** on success of a POST with a body: the parsed JSON, so the handler does not parse twice */
  json?: unknown;
}

function fail(code: ApiErrorCode, message: string, extra?: { retryAfterSeconds?: number }): GuardResult {
  return { ok: false, status: API_ERROR_STATUS[code], code, message, ...extra };
}

// ---- rate limit -------------------------------------------------------------------------------

export interface RateLimiter {
  /** Takes one token for `key`. `atMs` is injectable for tests. */
  take(key: string, atMs?: number): { ok: true } | { ok: false; retryAfterSeconds: number };
  reset(): void;
  size(): number;
}

const MAX_TRACKED_KEYS = 5000;

/** Token bucket per key: capacity `perMinute`, refilled continuously at perMinute/60 tokens a second. Best effort, per instance. */
export function createRateLimiter(opts: { perMinute: number; now?: () => number }): RateLimiter {
  const perMinute = opts.perMinute;
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, { tokens: number; last: number }>();
  const perMs = perMinute / 60000;

  function prune(at: number): void {
    // Drop buckets that have refilled completely; if that is not enough, drop the oldest entries.
    for (const [key, b] of buckets) {
      if (b.tokens + (at - b.last) * perMs >= perMinute) buckets.delete(key);
    }
    while (buckets.size >= MAX_TRACKED_KEYS) {
      const oldest = buckets.keys().next();
      if (oldest.done) break;
      buckets.delete(oldest.value);
    }
  }

  return {
    take(key, atMs) {
      const at = atMs ?? now();
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= MAX_TRACKED_KEYS) prune(at);
        b = { tokens: perMinute, last: at };
      } else {
        b.tokens = Math.min(perMinute, b.tokens + Math.max(0, at - b.last) * perMs);
        b.last = at;
        buckets.delete(key); // re-insert so the Map stays in least-recently-used order
      }
      buckets.set(key, b);
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return { ok: true };
      }
      const retryAfterSeconds = Math.max(1, Math.ceil((1 - b.tokens) / perMs / 1000));
      return { ok: false, retryAfterSeconds };
    },
    reset() {
      buckets.clear();
    },
    size() {
      return buckets.size;
    },
  };
}

const sharedLimiter = createRateLimiter({ perMinute: RATE_LIMIT_PER_MINUTE });

/** Test helper: empty the per-instance bucket that checkRequest uses. */
export function resetRateLimiter(): void {
  sharedLimiter.reset();
}

// ---- JSON shape helpers -----------------------------------------------------------------------

/** Nesting depth of a parsed value: a scalar is 0, `{}` or `[]` is 1, `{a:{}}` is 2. Iterative, so it cannot overflow the stack. */
export function jsonDepth(value: unknown): number {
  let max = 0;
  const stack: { v: unknown; d: number }[] = [{ v: value, d: 0 }];
  while (stack.length > 0) {
    const { v, d } = stack.pop()!;
    if (v === null || typeof v !== "object") continue;
    const depth = d + 1;
    if (depth > max) max = depth;
    const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
    for (const child of children) stack.push({ v: child, d: depth });
  }
  return max;
}

/**
 * Nesting depth of JSON TEXT, measured without parsing, so a hostile document is refused before JSON.parse.
 * Stops counting once `limit` is passed. Strings and escapes are skipped. Invalid JSON gives whatever depth it reaches;
 * JSON.parse rejects it afterwards.
 */
function jsonTextDepthExceeds(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i++; // backslash: skip the escaped character
      else if (c === 34) inString = false;
      continue;
    }
    if (c === 34) inString = true;
    else if (c === 123 || c === 91) {
      depth++;
      if (depth > limit) return true;
    } else if (c === 125 || c === 93) depth--;
  }
  return false;
}

/** Every string (values and object keys) must be at most `maxLen` characters. Checked with `.length` only, before any regex runs. */
export function assertStringCaps(value: unknown, maxLen: number): { ok: true } | { ok: false; path: string; length: number } {
  const stack: { v: unknown; path: string }[] = [{ v: value, path: "$" }];
  while (stack.length > 0) {
    const { v, path } = stack.pop()!;
    if (typeof v === "string") {
      if (v.length > maxLen) return { ok: false, path, length: v.length };
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) stack.push({ v: v[i], path: `${path}[${i}]` });
    } else if (v !== null && typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (k.length > maxLen) return { ok: false, path: `${path}.<key>`, length: k.length };
        stack.push({ v: child, path: `${path}.${k.length > 40 ? `${k.slice(0, 40)}...` : k}` });
      }
    }
  }
  return { ok: true };
}

/** Probe arguments must serialise to at most 4 KB (AC-24). */
export function checkProbeArgsSize(args: unknown): GuardResult {
  let text: string | undefined;
  try {
    text = JSON.stringify(args);
  } catch {
    return fail("bad_request", "Probe arguments are not valid JSON.");
  }
  if (text === undefined) return fail("bad_request", "Probe arguments are missing.");
  if (Buffer.byteLength(text, "utf8") > MAX_PROBE_ARGS_BYTES) {
    return fail("bad_request", `Probe arguments are larger than ${MAX_PROBE_ARGS_BYTES} bytes.`);
  }
  return { ok: true };
}

// ---- request check ----------------------------------------------------------------------------

/**
 * Rate-limit key: the first X-Forwarded-For entry. This is right only where the platform sets that header (Vercel does).
 * Behind a proxy that appends to a client-supplied header a caller can pick its own key, and with no header all callers
 * share one key. The bucket is per instance and best effort either way; the WAF rule is the real limit.
 */
function clientKey(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded === null) return "unknown";
  const first = (forwarded.split(",")[0] ?? "").trim();
  return first === "" ? "unknown" : first.slice(0, 64);
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

function isJsonContentType(header: string | null): boolean {
  if (header === null) return false;
  const mediaType = (header.split(";")[0] ?? "").trim().toLowerCase();
  return mediaType === "application/json";
}

/**
 * Checks, in order: same-origin (403), JSON content type on POST (415), body size (413), per-IP rate limit (429),
 * JSON depth and validity (400).
 * `bodyText` is the request body already read as text. Pass `null` to run the checks that need only headers
 * (origin, content type, content-length, rate limit) before reading a large body.
 */
export function checkRequest(req: Request, bodyText: string | null, opts?: { now?: number }): GuardResult {
  const origin = req.headers.get("origin");
  if (origin !== null) {
    const originHost = hostOf(origin);
    // The host the request was made to: from the URL, or from the Host / X-Forwarded-Host header when the platform
    // hands the handler an internal URL. The browser sets Origin; a page on another site cannot make it match.
    const urlHost = hostOf(req.url)?.toLowerCase();
    const headerHost = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
    const o = originHost?.toLowerCase();
    if (o === undefined || (o !== urlHost && (headerHost === "" || o !== headerHost))) {
      return fail("forbidden_origin", "Cross-origin requests are refused.");
    }
  }

  const isPost = req.method === "POST";
  if (isPost && !isJsonContentType(req.headers.get("content-type"))) {
    return fail("unsupported_media_type", "Send the request as application/json.");
  }

  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > MAX_BODY_BYTES) return fail("too_large", `The request body is larger than ${MAX_BODY_BYTES} bytes.`);
  }
  // UTF-8 uses at least one byte per character, so a string longer than the cap is over the cap without counting bytes.
  if (bodyText !== null && (bodyText.length > MAX_BODY_BYTES || Buffer.byteLength(bodyText, "utf8") > MAX_BODY_BYTES)) {
    return fail("too_large", `The request body is larger than ${MAX_BODY_BYTES} bytes.`);
  }

  const taken = opts?.now === undefined ? sharedLimiter.take(clientKey(req)) : sharedLimiter.take(clientKey(req), opts.now);
  if (!taken.ok) {
    return fail("rate_limited", "Too many requests. Try again shortly.", { retryAfterSeconds: taken.retryAfterSeconds });
  }

  if (isPost && bodyText !== null) {
    if (jsonTextDepthExceeds(bodyText, MAX_JSON_DEPTH)) {
      return fail("bad_request", `JSON is nested deeper than ${MAX_JSON_DEPTH} levels.`);
    }
    let json: unknown;
    try {
      json = JSON.parse(bodyText);
    } catch {
      return fail("bad_request", "The request body is not valid JSON.");
    }
    return { ok: true, json };
  }
  return { ok: true };
}
