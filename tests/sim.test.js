import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { virtualClock } from '../src/clock.js';
import { mulberry32 } from '../src/rng.js';
import { Gateway } from '../src/gateway.js';
import { createSimProviders, generateDay, DAY_INCIDENTS } from '../src/sim.js';
import { createDirectClient, replayDay, summarise } from '../src/replay.js';
import { aggregate } from '../src/audit.js';

const traffic = JSON.parse(readFileSync(new URL('../data/traffic.json', import.meta.url), 'utf8'));

test('the same seed always generates the same day of traffic', () => {
  assert.deepEqual(generateDay(traffic, { seed: 5, count: 200 }), generateDay(traffic, { seed: 5, count: 200 }));
  assert.notDeepEqual(generateDay(traffic, { seed: 5, count: 200 }), generateDay(traffic, { seed: 6, count: 200 }));
});

test('generated traffic has duplicates, near-duplicates and PII, in time order', () => {
  const day = generateDay(traffic, { seed: 1, count: 600 });
  assert.ok(day.some((r) => r.repeat === 'exact'));
  assert.ok(day.some((r) => r.repeat === 'near'));
  assert.ok(day.some((r) => r.pii));
  assert.ok(day.every((r, i) => i === 0 || r.atMs >= day[i - 1].atMs));
  assert.ok(day.every((r) => !/\{[a-z_]+\}/.test(r.prompt)), 'no unfilled slots');
});

async function oneDay(kind, count = 500) {
  const clock = virtualClock(0);
  const sim = createSimProviders({ seed: 9, clock, incidents: DAY_INCIDENTS });
  const client = kind === 'gateway' ? new Gateway({ providers: sim.providers, clock, rng: mulberry32(1) }) : createDirectClient({ providers: sim.providers, provider: kind, clock });
  const entries = await replayDay({ client, requests: generateDay(traffic, { seed: 9, count }), clock, progressEvery: 1e9 });
  return { entries, sim, summary: summarise(entries, { piiItemsSentUpstream: Object.values(sim.stats).reduce((s, p) => s + p.piiItemsReceived, 0) }) };
}

test('through the gateway apps see far fewer errors than calling the flaky provider directly', async () => {
  const direct = await oneDay('provider-a');
  const gw = await oneDay('gateway');
  assert.ok(direct.summary.errorRatePct > 10, `direct ${direct.summary.errorRatePct}`);
  assert.ok(gw.summary.errorRatePct < 2, `gateway ${gw.summary.errorRatePct}`);
});

test('through the gateway no PII reaches any provider, while direct calls leak it', async () => {
  const direct = await oneDay('provider-c');
  const gw = await oneDay('gateway');
  assert.ok(direct.summary.piiItemsSentUpstream > 0);
  assert.equal(gw.summary.piiItemsSentUpstream, 0);
  assert.ok(gw.summary.redactedItems > 0);
});

test('the gateway costs less than the standard-on-one-careful-provider setup and never answers below the requested quality', async () => {
  const direct = await oneDay('provider-c');
  const gw = await oneDay('gateway');
  assert.ok(gw.summary.totalCostEur < direct.summary.totalCostEur * 0.6);
  assert.equal(gw.summary.answeredBelowRequestedQuality, 0);
});

test('aggregating the audit log gives per-team spend that adds up to the total', async () => {
  const { entries } = await oneDay('gateway', 300);
  const agg = aggregate(entries, { teams: ['support', 'sales', 'ops'] });
  const sum = Object.values(agg.byTeam).reduce((s, t) => s + t.spendEur, 0);
  assert.ok(Math.abs(sum - agg.spendEur) < 1e-6);
  assert.equal(agg.latency.counts.reduce((a, b) => a + b, 0), agg.served);
});
