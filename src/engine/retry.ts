/** AC-10: transient failures (retryable) retry at most 3 times, delays 200, 400, 800 ms, same key. */
export const RETRY_DELAYS_MS = [200, 400, 800] as const;
