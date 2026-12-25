/**
 * Wire shapes of the HTTP API. Shared by routes, src/api/*, the Desk and tests.
 */
import { z } from "zod";
import { CRASH_POINTS } from "./errors.ts";
import { RECORDED_IDS, SOURCES } from "./types.ts";

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_JSON_DEPTH = 8;
export const MAX_PROBE_ARGS_BYTES = 4 * 1024;
export const MAX_STATE_BYTES = 256 * 1024;
export const MAX_JOURNAL_ENTRIES = 200;
/** per-IP token bucket per instance (best effort; behind Vercel the first X-Forwarded-For entry is set by the platform, and the WAF rule is the real limit) */
export const RATE_LIMIT_PER_MINUTE = 30;
export const SEAL_HEADER_VERSION = "signoff-ops/v1|";

const RequestText = z.string().min(1).max(500);

export const StartActionSchema = z.object({
  action: z.literal("start"),
  source: z.enum(SOURCES),
  workflow: z.string().max(64).optional(),
  request: RequestText,
  recordedId: z.enum(RECORDED_IDS).optional(),
  options: z
    .object({
      flaky: z.object({ tool: z.string().max(64), failFirst: z.number().int().min(0).max(10) }).optional(),
    })
    .optional(),
});

export const RunActionSchema = z.discriminatedUnion("action", [
  StartActionSchema,
  z.object({ action: z.literal("advance") }),
  z.object({
    action: z.literal("decide"),
    stepId: z.string().max(16),
    decision: z.enum(["approve", "reject", "edit"]),
    /** for edit: the full replacement arguments */
    args: z.record(z.string(), z.unknown()).optional(),
    reason: z.string().max(300).optional(),
    /**
     * approve / edit only: record the approval but do NOT send yet. The step stays `approved` (unsent, TTL applies);
     * the visitor can then press "Tamper after approval" or send with `advance`. Without `hold`, the server sends at once.
     */
    hold: z.boolean().optional(),
  }),
  z.object({ action: z.literal("reissue"), stepId: z.string().max(16) }),
  z.object({ action: z.literal("arm_crash"), point: z.enum(CRASH_POINTS) }),
  z.object({ action: z.literal("retry") }),
  z.object({ action: z.literal("tamper"), stepId: z.string().max(16) }),
  z.object({ action: z.literal("set_flaky"), tool: z.string().max(64), failFirst: z.number().int().min(0).max(10) }),
  z.object({ action: z.literal("reset") }),
]);
export type RunAction = z.infer<typeof RunActionSchema>;

/** POST /api/run body: an action plus the sealed state the browser holds (absent for `start`). */
export const RunRequestSchema = z.object({
  action: RunActionSchema,
  sealed: z.string().max(MAX_STATE_BYTES * 2).optional(),
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

export const API_ERROR_CODES = [
  "bad_request",
  "bad_seal",
  "old_version",
  "too_large",
  "rate_limited",
  "not_configured",
  "forbidden_origin",
  "unsupported_media_type",
  "internal",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiError {
  error: { code: ApiErrorCode; message: string; retryAfterSeconds?: number };
}
export const API_ERROR_STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  bad_seal: 400,
  old_version: 400,
  too_large: 413,
  rate_limited: 429,
  not_configured: 503,
  forbidden_origin: 403,
  unsupported_media_type: 415,
  internal: 500,
};

export const ProbeRequestSchema = z.object({
  tool: z.string().min(1).max(80),
  args: z.record(z.string(), z.unknown()),
});
export type ProbeRequest = z.infer<typeof ProbeRequestSchema>;

export interface ProbeResponse {
  decision: "allow" | "approval" | "deny";
  /** a policy rule id, or `invalid_args` (the discovered schema refused arguments the policy accepted) */
  rule?: string;
  reasons: string[];
  warnings: { rule: string; message: string }[];
  /** hash the write would be approved under (writes only; never executed from the probe) */
  hash?: string;
  /** reads only: bounded, redacted result text */
  result?: unknown;
  /** reads only: the result was cut to the row and size caps */
  truncated?: boolean;
}

export const VerifyRequestSchema = z.object({ journal: z.array(z.unknown()).max(MAX_JOURNAL_ENTRIES + 50) });
export interface VerifyResponse {
  ok: boolean;
  firstBadIndex?: number;
  reason?: string;
}
