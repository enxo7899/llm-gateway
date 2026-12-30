// Replays the same seeded day three ways and writes docs/results.json.
// Run: npm run benchmark
import { readFileSync, writeFileSync } from 'node:fs';
import { virtualClock } from '../src/clock.js';
import { mulberry32 } from '../src/rng.js';
import { Gateway } from '../src/gateway.js';
import { createSimProviders, generateDay, DAY_INCIDENTS } from '../src/sim.js';
import { createDirectClient, replayDay, summarise } from '../src/replay.js';
import { MODELS, TEAMS, SETTINGS, PRICE_NOTE } from '../src/config.js';

const SEED = 2026;
const COUNT = 1500;
const traffic = JSON.parse(readFileSync(new URL('../data/traffic.json', import.meta.url), 'utf8'));
const TIGHT = {
  support: { ...TEAMS.support, dailyCapEur: 0.45 },
  sales: { ...TEAMS.sales, dailyCapEur: 0.15 },
  ops: { ...TEAMS.ops, dailyCapEur: 0.35 },
};
const requests = generateDay(traffic, { seed: SEED, count: COUNT });

async function run(kind, teams = TEAMS) {
  const clock = virtualClock(0);
  const sim = createSimProviders({ seed: SEED, clock, incidents: DAY_INCIDENTS });
  const client = kind === 'gateway'
    ? new Gateway({ providers: sim.providers, clock, teams, rng: mulberry32(SEED + 1) })
    : createDirectClient({ providers: sim.providers, provider: kind, clock });
  const entries = await replayDay({ client, requests, clock, progressEvery: 1e9 });
  const piiItemsSentUpstream = Object.values(sim.stats).reduce((s, p) => s + p.piiItemsReceived, 0);
  const summary = summarise(entries, { piiItemsSentUpstream, providers: Object.keys(sim.providers) });
  if (kind === 'gateway') {
    summary.upstreamCalls = Object.values(sim.stats).reduce((s, p) => s + p.calls, 0);
    summary.capsEur = Object.fromEntries(Object.entries(teams).map(([k, v]) => [k, v.dailyCapEur]));
    summary.everyTeamWithinCap = Object.entries(summary.spendByTeamEur).every(([k, v]) => v <= teams[k].dailyCapEur);
    summary.callsByProvider = Object.fromEntries(Object.entries(sim.stats).map(([k, v]) => [k, v.calls]));
  }
  return summary;
}

const results = {
  generatedBy: 'node scripts/benchmark.mjs',
  note: 'Simulated providers on a virtual clock, one seeded day of fictional Vela Freight traffic. ' + PRICE_NOTE,
  seed: SEED,
  requests: COUNT,
  duplicatesInTraffic: {
    exact: requests.filter((r) => r.repeat === 'exact').length,
    near: requests.filter((r) => r.repeat === 'near').length,
    withPii: requests.filter((r) => r.pii).length,
  },
  incidents: DAY_INCIDENTS,
  caps: Object.fromEntries(Object.entries(TEAMS).map(([k, v]) => [k, v.dailyCapEur])),
  models: MODELS,
  settings: SETTINGS,
  runs: {
    'direct-provider-c': await run('provider-c'),
    'direct-provider-a': await run('provider-a'),
    gateway: await run('gateway'),
    'gateway-tight-budgets': await run('gateway', TIGHT),
  },
};
// BENCHMARK_OUT lets the test suite check that the committed results still match the code.
writeFileSync(process.env.BENCHMARK_OUT || new URL('../docs/results.json', import.meta.url), JSON.stringify(results, null, 2) + '\n');
for (const [k, v] of Object.entries(results.runs)) {
  console.log(`${k.padEnd(18)} cost EUR ${v.totalCostEur}  p50 ${v.p50Ms}ms  p95 ${v.p95Ms}ms  errors ${v.errorRatePct}%  cache ${v.cacheHitRatePct}%  blocked ${v.blockedByBudget}  redacted ${v.redactedItems}  pii upstream ${v.piiItemsSentUpstream}`);
}
