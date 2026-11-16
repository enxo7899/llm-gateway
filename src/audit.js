/** Structured audit log (one JSON line per request) and aggregation for the dashboard. It never stores prompt text. */

export class AuditLog {
  /** @param {{sink?: (line: string) => void, keep?: number}} [opts] */
  constructor({ sink, keep = 5000 } = {}) {
    this.sink = sink;
    this.keep = keep;
    /** @type {object[]} */
    this.entries = [];
  }

  record(entry) {
    this.entries.push(entry);
    if (this.entries.length > this.keep) this.entries.shift();
    this.sink?.(JSON.stringify(entry));
  }

  clear() { this.entries.length = 0; }
}

/** @param {number[]} sorted ascending @param {number} p 0..100 */
export function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export const LATENCY_EDGES = [0, 100, 200, 400, 800, 1200, 1800, 2500, 4000, 8000, Infinity];

/**
 * @param {object[]} entries audit entries
 * @param {{teams?: string[], providers?: string[]}} [opts]
 */
export function aggregate(entries, { teams = [], providers = [] } = {}) {
  const byTeam = Object.fromEntries(teams.map((t) => [t, { requests: 0, served: 0, spendEur: 0, blocked: 0, cacheHits: 0 }]));
  const byProvider = Object.fromEntries(providers.map((p) => [p, { attempts: 0, ok: 0, errors: 0 }]));
  const redactions = { email: 0, phone: 0, iban: 0, card: 0 };
  const lat = [];
  const counts = new Array(LATENCY_EDGES.length - 1).fill(0);
  let served = 0, errors = 0, blocked = 0, hits = 0, spendMicro = 0;

  for (const e of entries) {
    const t = (byTeam[e.team] ??= { requests: 0, served: 0, spendEur: 0, blocked: 0, cacheHits: 0 });
    t.requests++;
    t.spendEur += e.costEur;
    spendMicro += Math.round(e.costEur * 1e6);
    for (const k of Object.keys(redactions)) redactions[k] += e.redactions?.[k] ?? 0;
    for (const a of e.attempts) {
      const p = (byProvider[a.provider] ??= { attempts: 0, ok: 0, errors: 0 });
      p.attempts++;
      if (a.outcome === 'ok') p.ok++; else p.errors++;
    }
    if (e.status === 'ok') {
      served++; t.served++;
      if (e.cache !== 'miss') { hits++; t.cacheHits++; }
      lat.push(e.latencyMs);
      const bin = LATENCY_EDGES.findIndex((edge, i) => e.latencyMs >= edge && e.latencyMs < LATENCY_EDGES[i + 1]);
      counts[bin]++;
    } else if (e.errorCode === 'budget_exceeded' || e.errorCode === 'rate_limited') {
      blocked++; t.blocked++;
    } else errors++;
  }
  lat.sort((a, b) => a - b);
  return {
    requests: entries.length, served, errors, blocked,
    errorRate: entries.length ? errors / entries.length : 0,
    cacheHits: hits, cacheHitRate: served ? hits / served : 0,
    spendEur: spendMicro / 1e6,
    latency: { p50: percentile(lat, 50), p95: percentile(lat, 95), edges: LATENCY_EDGES.map((e) => (Number.isFinite(e) ? e : null)), counts },
    redactions, byTeam, byProvider,
  };
}
