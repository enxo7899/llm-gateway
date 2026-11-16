import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRoute } from '../src/router.js';
import { MODELS } from '../src/config.js';
import { NoRouteError } from '../src/errors.js';

const plan = (tier, policy = { minTier: 1, allowedProviders: null }) =>
  planRoute({ models: MODELS, team: 't', policy, tier, promptTokens: 300, maxTokens: 512 });

test('the cheapest model that meets the quality tier comes first', () => {
  assert.equal(plan(1)[0].id, 'a-lite');
  assert.equal(plan(2)[0].id, 'a-plus');
  assert.equal(plan(3)[0].id, 'c-careful');
});

test('the fallback chain only holds models that also meet the tier, cheapest first', () => {
  const chain = plan(2);
  assert.ok(chain.every((m) => m.quality >= 2));
  assert.deepEqual(chain.map((m) => m.worstCaseMicro), [...chain.map((m) => m.worstCaseMicro)].sort((a, b) => a - b));
});

test('a team policy can raise the minimum tier and restrict providers', () => {
  assert.equal(plan(1, { minTier: 2, allowedProviders: null })[0].quality, 2);
  assert.ok(plan(1, { minTier: 1, allowedProviders: ['provider-b'] }).every((m) => m.provider === 'provider-b'));
});

test('asking for a tier no allowed model can meet is a clear error', () => {
  assert.throws(() => plan(3, { minTier: 1, allowedProviders: ['provider-a'] }), NoRouteError);
});
