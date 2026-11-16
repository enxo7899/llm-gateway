/** Retries with exponential backoff, full jitter, retry-after support and an overall deadline. */

/**
 * @template T
 * @param {(attempt: number) => Promise<T>} fn called with the attempt number, starting at 1
 * @param {object} opts
 * @param {import('./clock.js').Clock} opts.clock
 * @param {number} [opts.maxAttempts]
 * @param {number} [opts.baseMs] first backoff ceiling
 * @param {number} [opts.factor]
 * @param {number} [opts.maxMs] backoff ceiling
 * @param {number} [opts.maxRetryAfterMs] a retry-after longer than this is not waited for
 * @param {() => number} [opts.rng]
 * @param {number} [opts.deadlineAt] absolute time after which we stop waiting
 * @param {(err: unknown) => boolean} [opts.isRetryable]
 * @param {() => boolean} [opts.shouldContinue] checked after the wait, for example a circuit breaker
 * @param {(info: {attempt: number, delayMs: number, source: 'retry-after'|'backoff', error: unknown}) => void} [opts.onRetry]
 * @returns {Promise<T>} the result, or the last error if retrying stopped
 */
export async function withRetry(fn, opts) {
  const {
    clock, maxAttempts = 3, baseMs = 200, factor = 2, maxMs = 4000, maxRetryAfterMs = 5000,
    rng = Math.random, deadlineAt = Infinity, isRetryable = () => true, shouldContinue = () => true, onRetry,
  } = opts;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryable(err)) throw err;
      const ra = /** @type {any} */ (err)?.retryAfterMs;
      const hasRetryAfter = Number.isFinite(ra) && ra >= 0;
      if (hasRetryAfter && ra > maxRetryAfterMs) throw err;
      const delayMs = hasRetryAfter ? ra : Math.floor(rng() * Math.min(maxMs, baseMs * factor ** (attempt - 1)));
      if (clock.now() + delayMs >= deadlineAt) throw err;
      onRetry?.({ attempt, delayMs, source: hasRetryAfter ? 'retry-after' : 'backoff', error: err });
      await clock.sleep(delayMs);
      if (!shouldContinue()) throw err;
    }
  }
}
