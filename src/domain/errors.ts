import { z } from "zod";

/** Errors from servers and from the host. The host never string-matches `message`; it reads `code` and `retryable`. */
export const ToolErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
});
export type ToolError = z.infer<typeof ToolErrorSchema>;

/** Codes the servers and host use. Others are allowed; these are the ones tests rely on. */
export const ERROR_CODES = [
  "NOT_FOUND",
  "CONFLICT",
  "UNAVAILABLE",
  "INVALID_INPUT",
  "TIMEOUT",
  "TRANSPORT_CLOSED",
  "INTERNAL",
] as const;

/** Thrown by the engine at an injected crash point (AC-08). Never thrown by anything else. */
export class InjectedCrash extends Error {
  point: CrashPoint;
  constructor(point: CrashPoint) {
    super(`injected crash (${point})`);
    this.name = "InjectedCrash";
    this.point = point;
  }
}

export const CRASH_POINTS = ["before_send", "after_send"] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];
