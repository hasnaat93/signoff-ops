/** AC-10: transient failures (retryable) are retried with the SAME key; delays 200 then 400 ms (the 800 ms entry is unused at 3 attempts). */
import type { Sleep } from "../domain/clock.ts";

export const RETRY_DELAYS_MS = [200, 400, 800] as const;

/** What one attempt returns. A thrown exception is NOT an attempt result: it propagates (InjectedCrash must). */
export type AttemptResult<T, E> = { ok: true; value: T } | { ok: false; error: E };

export interface RetryOptions<E> {
  /** TOTAL attempts, first try included (policy `limits.maxAttempts`, 3). Values below 1 count as 1. */
  maxAttempts: number;
  sleep: Sleep;
  /** true for transient errors only (`retryable: true`); policy denials, rejections and non-retryable errors are never retried */
  isRetryable: (error: E) => boolean;
  /** awaited before each sleep, so the engine can journal `retry_scheduled` */
  onRetry?: (info: { attempt: number; nextAttempt: number; delayMs: number; error: E }) => void | Promise<void>;
}

export type RetryOutcome<T, E> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; error: E; attempts: number; /** true when the last error was retryable but attempts ran out */ exhausted: boolean };

/**
 * Runs `fn` up to `maxAttempts` times in total.
 * Rule: after a failed attempt k (1-based) that is retryable and k < maxAttempts, sleep RETRY_DELAYS_MS[k - 1]
 * (200, then 400) and try again; `fn` receives the attempt number so the caller reuses ONE idempotency key.
 * A non-retryable error stops at once. Exceptions thrown by `fn` are not caught.
 * @returns `{ok: true, value, attempts}` or `{ok: false, error: last error, attempts, exhausted}`.
 */
export async function withRetry<T, E>(fn: (attempt: number) => Promise<AttemptResult<T, E>>, opts: RetryOptions<E>): Promise<RetryOutcome<T, E>> {
  const max = Math.max(1, Math.floor(opts.maxAttempts));
  for (let attempt = 1; ; attempt++) {
    const r = await fn(attempt);
    if (r.ok) return { ok: true, value: r.value, attempts: attempt };
    const retryable = opts.isRetryable(r.error);
    if (!retryable || attempt >= max) return { ok: false, error: r.error, attempts: attempt, exhausted: retryable };
    const delayMs = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
    await opts.onRetry?.({ attempt, nextAttempt: attempt + 1, delayMs, error: r.error });
    await opts.sleep(delayMs);
  }
}
