/** Replay a generated day through a gateway or a direct client, and summarise what the apps saw. */
import { aggregate, percentile } from './audit.js';
import { MODELS, TEAMS } from './config.js';
import { costMicro, estimateTokens, microToEur } from './pricing.js';
import { ProviderError } from './errors.js';

/**
 * A client that calls one provider directly: no retries, no fallback, no cache, no redaction, no budget.
 * This is the "before" picture.
 * @param {{providers: Record<string, any>, provider: string, clock: import('./clock.js').Clock, maxTokens?: number, models?: import('./config.js').Model[]}} opts
 */
export function createDirectClient({ providers, provider, clock, maxTokens = 512, models = MODELS }) {
  const own = models.filter((m) => m.provider === provider).sort((a, b) => a.quality - b.quality);
  return {
    name: `direct to ${provider}`,
    async handle(req) {
      const start = clock.now();
      const model = own.find((m) => m.quality >= req.tier) ?? own[own.length - 1];
      const shortfall = model.quality < req.tier;
      const entry = {
        id: req.id, ts: start, team: req.team, tier: req.tier, status: 'ok', route: { provider, model: model.id }, attempts: [], skipped: [],
        cache: 'miss', redactions: {}, tokens: { in: estimateTokens(req.prompt), out: 0 }, costEur: 0, latencyMs: 0, qualityShortfall: shortfall,
      };
      try {
        const r = await providers[provider].call({ model: model.id, messages: [{ role: 'user', content: req.prompt }], max_tokens: maxTokens }, { timeoutMs: 8000 });
        entry.costEur = microToEur(costMicro(model, r.usage));
        entry.tokens = { in: r.usage.prompt_tokens, out: r.usage.completion_tokens };
        entry.attempts.push({ provider, model: model.id, outcome: 'ok', ms: clock.now() - start, backoffMs: 0 });
      } catch (err) {
        entry.status = 'error';
        entry.errorCode = err instanceof ProviderError ? (err.kind === 'http' ? `http_${err.status}` : err.kind) : 'error';
        entry.attempts.push({ provider, model: model.id, outcome: entry.errorCode, ms: clock.now() - start, backoffMs: 0 });
      }
      entry.latencyMs = clock.now() - start;
      return { ok: entry.status === 'ok', entry, trace: [] };
    },
  };
}

/**
 * Send every request at its arrival time. Sequential on purpose: the virtual clock then gives exact, repeatable latencies.
 * @param {{client: {handle: (r: any) => Promise<any>}, requests: any[], clock: any, onProgress?: (done: number, total: number, last: any) => Promise<void>|void, progressEvery?: number}} opts
 * @returns {Promise<object[]>} audit-style entries, in order
 */
export async function replayDay({ client, requests, clock, onProgress, progressEvery = 25 }) {
  const entries = [];
  for (let i = 0; i < requests.length; i++) {
    const r = requests[i];
    clock.advanceTo(r.atMs);
    const res = await client.handle(r);
    entries.push(res.entry);
    if (onProgress && ((i + 1) % progressEvery === 0 || i === requests.length - 1)) await onProgress(i + 1, requests.length, res);
  }
  return entries;
}

/**
 * The numbers apps care about.
 * @param {object[]} entries
 * @param {{piiItemsSentUpstream?: number, teams?: string[], providers?: string[]}} [extra]
 */
export function summarise(entries, { piiItemsSentUpstream = 0, teams = Object.keys(TEAMS), providers = [] } = {}) {
  const agg = aggregate(entries, { teams, providers });
  const spend = agg.spendEur;
  const redacted = Object.values(agg.redactions).reduce((a, b) => a + b, 0);
  const lat = entries.filter((e) => e.status === 'ok').map((e) => e.latencyMs).sort((a, b) => a - b);
  const retries = entries.reduce((s, e) => s + Math.max(0, e.attempts.length - 1), 0);
  const fallbacks = entries.filter((e) => e.status === 'ok' && e.skipped.length + new Set(e.attempts.map((a) => a.provider)).size > 1).length;
  return {
    requests: entries.length,
    served: agg.served,
    errors: agg.errors,
    errorRatePct: round(agg.errorRate * 100, 2),
    blockedByBudget: entries.filter((e) => e.errorCode === 'budget_exceeded').length,
    blockedByRateLimit: entries.filter((e) => e.errorCode === 'rate_limited').length,
    totalCostEur: round(spend, 4),
    costPer1000ServedEur: agg.served ? round((spend / agg.served) * 1000, 4) : 0,
    p50Ms: percentile(lat, 50),
    p95Ms: percentile(lat, 95),
    cacheHitRatePct: round(agg.cacheHitRate * 100, 1),
    cacheHits: agg.cacheHits,
    redactedItems: redacted,
    piiItemsSentUpstream,
    retries,
    requestsServedAfterFallback: fallbacks,
    answeredBelowRequestedQuality: entries.filter((e) => e.qualityShortfall).length,
    spendByTeamEur: Object.fromEntries(Object.entries(agg.byTeam).map(([t, v]) => [t, round(v.spendEur, 4)])),
    blockedByTeam: Object.fromEntries(Object.entries(agg.byTeam).map(([t, v]) => [t, v.blocked])),
  };
}

const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
