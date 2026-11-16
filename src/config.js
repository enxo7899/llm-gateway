/**
 * Default models, prices, teams and gateway settings.
 * PRICES ARE FICTIONAL: they are invented for this demo and are not any real vendor's rates.
 * Price unit: EUR per million tokens, which is numerically the same as micro-EUR per token.
 */

/** @typedef {{id: string, provider: string, quality: 1|2|3, inPerM: number, outPerM: number, upstream?: string}} Model */

export const PRICE_NOTE = 'Prices are fictional and chosen only to make the demo meaningful.';

export const TIERS = { basic: 1, standard: 2, careful: 3 };

/** @type {Model[]} */
export const MODELS = [
  { id: 'a-lite',     provider: 'provider-a', quality: 1, inPerM: 0.15, outPerM: 0.60 },
  { id: 'a-plus',     provider: 'provider-a', quality: 2, inPerM: 0.90, outPerM: 3.60 },
  { id: 'b-fast',     provider: 'provider-b', quality: 1, inPerM: 0.25, outPerM: 1.00 },
  { id: 'b-pro',      provider: 'provider-b', quality: 2, inPerM: 1.20, outPerM: 4.80 },
  { id: 'c-balanced', provider: 'provider-c', quality: 2, inPerM: 2.40, outPerM: 9.60 },
  { id: 'c-careful',  provider: 'provider-c', quality: 3, inPerM: 6.00, outPerM: 24.00 },
];

/**
 * Per-team policy. `minTier` raises every request to at least that quality;
 * `allowedProviders` (null = all) restricts routing.
 */
export const TEAMS = {
  support: { label: 'Support', dailyCapEur: 0.80, rpm: 60, minTier: 1, allowedProviders: null },
  sales:   { label: 'Sales',   dailyCapEur: 0.30, rpm: 30, minTier: 1, allowedProviders: null },
  ops:     { label: 'Ops',     dailyCapEur: 0.60, rpm: 40, minTier: 1, allowedProviders: null },
};

export const SETTINGS = {
  attemptsPerProvider: 2,
  baseBackoffMs: 200,
  maxBackoffMs: 3000,
  maxRetryAfterMs: 4000,
  attemptTimeoutMs: 4000,
  deadlineMs: 12000,
  maxTokens: 512,
  breaker: { failureThreshold: 4, cooldownMs: 30000, halfOpenMax: 1 },
  cache: { ttlMs: 60 * 60 * 1000, nearThreshold: 0.9, maxEntriesPerTeam: 400 },
};
