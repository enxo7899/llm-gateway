import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ResponseCache, normalise, jaccard, ngrams } from '../src/cache.js';
import { virtualClock } from '../src/clock.js';

const make = (overrides = {}) => {
  const clock = virtualClock(0);
  return { clock, cache: new ResponseCache({ clock, ttlMs: 1000, nearThreshold: 0.9, maxEntriesPerTeam: 3, ...overrides }) };
};
const Q = 'Draft a polite reply to a customer whose shipment VF-123456 is three days late because of a customs inspection.';

test('the exact same prompt is served from cache', () => {
  const { cache } = make();
  cache.store('support', 1, Q, { content: 'A' });
  assert.equal(cache.lookup('support', 1, Q).kind, 'exact');
});

test('a near-duplicate (case, punctuation, a polite word) is served from cache', () => {
  const { cache } = make();
  cache.store('support', 1, Q, { content: 'A' });
  const hit = cache.lookup('support', 1, Q.toLowerCase().replace('.', '!!') + ' Thanks');
  assert.equal(hit?.kind, 'near');
  assert.ok(hit.similarity >= 0.9);
});

test('prompts that differ in a number are never treated as near-duplicates', () => {
  const { cache } = make();
  cache.store('support', 1, Q, { content: 'A' });
  assert.equal(cache.lookup('support', 1, Q.replace('VF-123456', 'VF-123457')), null);
});

test('a different question is not served from cache', () => {
  const { cache } = make();
  cache.store('support', 1, Q, { content: 'A' });
  assert.equal(cache.lookup('support', 1, 'What are the pickup hours at the Durres depot on a Saturday morning?'), null);
});

test('cache never returns another team\'s answer', () => {
  const { cache } = make();
  cache.store('support', 1, Q, { content: 'support answer' });
  assert.equal(cache.lookup('sales', 1, Q), null);
  assert.equal(cache.lookup('ops', 1, Q.toUpperCase()), null);
});

test('a cached answer for a lower quality tier is not served to a higher tier', () => {
  const { cache } = make();
  cache.store('support', 1, Q, { content: 'A' });
  assert.equal(cache.lookup('support', 3, Q), null);
});

test('cached answers expire after the TTL', () => {
  const { cache, clock } = make();
  cache.store('support', 1, Q, { content: 'A' });
  clock.advanceTo(999);
  assert.ok(cache.lookup('support', 1, Q));
  clock.advanceTo(1001);
  assert.equal(cache.lookup('support', 1, Q), null);
});

test('the cache keeps at most the configured entries per team, dropping the oldest', () => {
  const { cache } = make();
  for (let i = 0; i < 5; i++) cache.store('ops', 1, `completely different prompt number ${i} ${'x'.repeat(i * 9)}`, { content: i });
  assert.equal(cache.size('ops'), 3);
});

test('normalising and 3-gram similarity behave sensibly', () => {
  assert.equal(normalise('  Hello,   WORLD!! '), 'hello world');
  assert.equal(jaccard(ngrams('abc'), ngrams('abc')), 1);
  assert.ok(jaccard(ngrams('shipment delayed'), ngrams('invoice question')) < 0.2);
});
