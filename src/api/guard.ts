/** Abuse caps (AC-24): body 256 KB -> 413, depth 8 / probe args 4 KB -> 400, per-instance rate limit -> 429, same-origin check, JSON content type. */
import { notImplemented } from "../domain/todo.ts";

export interface GuardResult {
  ok: boolean;
  status?: number;
  code?: string;
  message?: string;
  retryAfterSeconds?: number;
}
export function checkRequest(_req: Request, _bodyText: string | null, _opts?: { now?: number }): GuardResult {
  return notImplemented("checkRequest");
}
