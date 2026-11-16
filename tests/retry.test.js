import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRetry } from '../src/retry.js';
import { virtualClock } from '../src/clock.js';
import { mulberry32 } from '../src/rng.js';
import { ProviderError } from '../src/errors.js';

const fail = (extra = {}) => new ProviderError('boom', { status: 503, ...extra });

test('retries until success and returns the result', async () => {
  const clock = virtualClock(0);
  let n = 0;
  const out = await withRetry(async () => { if (++n < 3) throw fail(); return 'ok'; }, { clock, maxAttempts: 5, rng: () => 0.5 });
  assert.equal(out, 'ok');
  assert.equal(n, 3);
});

test('property: every backoff wait is between zero and the exponential ceiling (seeded)', async () => {
  const rng = mulberry32(3);
  for (let run = 0; run < 100; run++) {
    const clock = virtualClock(0);
    const waits = [];
    await withRetry(async () => { throw fail(); }, {
      clock, rng, maxAttempts: 6, baseMs: 100, factor: 2, maxMs: 1000, onRetry: (i) => waits.push(i.delayMs),
    }).catch(() => {});
    assert.equal(waits.length, 5);
    waits.forEach((w, i) => assert.ok(w >= 0 && w <= Math.min(1000, 100 * 2 ** i), `wait ${w} at retry ${i + 1}`));
  }
});

test('a retry-after from the provider is waited for exactly', async () => {
  const clock = virtualClock(0);
  const waits = [];
  let n = 0;
  await withRetry(async () => { if (++n === 1) throw fail({ status: 429, retryAfterMs: 1700 }); return 1; }, {
    clock, onRetry: (i) => waits.push([i.delayMs, i.source]),
  });
  assert.deepEqual(waits, [[1700, 'retry-after']]);
  assert.equal(clock.now(), 1700);
});

test('retrying stops when the next wait would pass the overall deadline', async () => {
  const clock = virtualClock(0);
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw fail({ retryAfterMs: 3000 }); }, { clock, maxAttempts: 10, deadlineAt: 5000 }));
  assert.equal(n, 2);
  assert.ok(clock.now() <= 5000);
});

test('a retry-after longer than the allowed maximum is not waited for', async () => {
  const clock = virtualClock(0);
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw fail({ retryAfterMs: 60000 }); }, { clock, maxRetryAfterMs: 5000 }));
  assert.equal(n, 1);
  assert.equal(clock.now(), 0);
});

test('an error that is not retryable is thrown at once', async () => {
  const clock = virtualClock(0);
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw new Error('bad request'); }, { clock, isRetryable: () => false }));
  assert.equal(n, 1);
});
