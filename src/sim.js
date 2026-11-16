/**
 * Simulator: three fake providers with seeded latency, error rates and prices, plus a seeded
 * traffic generator that replays a day of requests from data/traffic.json.
 * All provider names and replies here are offline stand-ins; no network is used.
 */
import { mulberry32, normal, pick, pickWeighted } from './rng.js';
import { ProviderError } from './errors.js';
import { estimateTokens } from './pricing.js';
import { countPii } from './redact.js';
import { MODELS } from './config.js';

export const HOUR = 3600 * 1000;

/** Behaviour of each simulated provider. */
export const PROFILES = {
  'provider-a': { medianMs: 900, sigma: 0.45, errorRate: 0.05 },
  'provider-b': { medianMs: 380, sigma: 0.40, errorRate: 0.02 },
  'provider-c': { medianMs: 1500, sigma: 0.35, errorRate: 0.01 },
};

/** Bad spells for the replayed day (milliseconds since midnight). Each provider has one. */
export const DAY_INCIDENTS = [
  { provider: 'provider-a', fromMs: 10 * HOUR, toMs: 11.5 * HOUR, down: true },
  { provider: 'provider-b', fromMs: 14 * HOUR, toMs: 14.75 * HOUR, extraLatencyMs: 1200, errorRate: 0.5 },
  { provider: 'provider-c', fromMs: 15.5 * HOUR, toMs: 16 * HOUR, extraLatencyMs: 3000, errorRate: 0.2 },
];

const OUTPUT_MEDIAN = { 1: 70, 2: 170, 3: 240 };

/**
 * @param {object} opts
 * @param {number} opts.seed
 * @param {import('./clock.js').Clock} opts.clock
 * @param {Array<{provider: string, fromMs: number, toMs: number, down?: boolean, extraLatencyMs?: number, errorRate?: number}>} [opts.incidents]
 * @param {import('./config.js').Model[]} [opts.models]
 */
export function createSimProviders({ seed, clock, incidents = [], models = MODELS }) {
  const qualityOf = Object.fromEntries(models.map((m) => [m.id, m.quality]));
  /** Manual faults that the demo UI toggles. */
  const faults = Object.fromEntries(Object.keys(PROFILES).map((id) => [id, { down: false, extraLatencyMs: 0, errorRate: 0 }]));
  const stats = Object.fromEntries(Object.keys(PROFILES).map((id) => [id, { calls: 0, piiItemsReceived: 0 }]));
  const providers = {};

  for (const [id, profile] of Object.entries(PROFILES)) {
    const rng = mulberry32(seed + id.charCodeAt(id.length - 1) * 7919);
    providers[id] = {
      async call(req, { timeoutMs }) {
        const now = clock.now();
        const f = { ...faults[id] };
        for (const w of incidents) {
          if (w.provider === id && now >= w.fromMs && now < w.toMs) {
            f.down ||= !!w.down; f.extraLatencyMs += w.extraLatencyMs ?? 0; f.errorRate = Math.max(f.errorRate, w.errorRate ?? 0);
          }
        }
        const text = req.messages.map((m) => m.content).join('\n');
        stats[id].calls++;
        stats[id].piiItemsReceived += countPii(text);
        // Draw every random number up front so behaviour does not depend on which branch runs.
        const rLatency = normal(rng), rErr = rng(), rKind = rng(), rRetry = rng(), rOut = normal(rng);
        const latency = Math.round(Math.max(30, profile.medianMs * Math.exp(profile.sigma * rLatency)) + f.extraLatencyMs);

        if (f.down) { await clock.sleep(Math.min(120, timeoutMs)); throw new ProviderError('503 service unavailable', { status: 503 }); }
        if (rErr < profile.errorRate + f.errorRate) {
          if (rKind < 0.6) { await clock.sleep(Math.min(Math.round(latency * 0.4), timeoutMs)); throw new ProviderError('503 service unavailable', { status: 503 }); }
          if (rKind < 0.85) {
            await clock.sleep(Math.min(80, timeoutMs));
            throw new ProviderError('429 too many requests', { status: 429, retryAfterMs: 400 + Math.floor(rRetry * 1200) });
          }
          await clock.sleep(timeoutMs);
          throw new ProviderError('upstream timed out', { kind: 'timeout' });
        }
        if (latency > timeoutMs) { await clock.sleep(timeoutMs); throw new ProviderError('upstream timed out', { kind: 'timeout' }); }
        await clock.sleep(latency);

        const q = qualityOf[req.model] ?? 1;
        const completion = Math.min(req.max_tokens, Math.max(12, Math.round(OUTPUT_MEDIAN[q] * Math.exp(0.5 * rOut))));
        const last = req.messages[req.messages.length - 1].content;
        const placeholders = [...new Set(text.match(/\[[A-Z]+_\d+\]/g) ?? [])];
        const note = placeholders.length ? ` Details kept on file: ${placeholders.join(', ')}.` : '';
        return {
          content: `Offline stand-in reply from ${req.model}: ${last.replace(/\s+/g, ' ').slice(0, 110)}...${note}`,
          usage: { prompt_tokens: estimateTokens(text), completion_tokens: completion },
        };
      },
    };
  }
  return { providers, faults, stats };
}

/**
 * Fill {slot} placeholders from pools and generators, resolving nested slots.
 * @param {string} template
 * @param {any} traffic
 * @param {() => number} rng
 * @param {Record<string, string>} cache values already chosen for this prompt (same slot = same value)
 */
function fill(template, traffic, rng, cache) {
  let out = template;
  for (let pass = 0; pass < 3 && /\{[a-z_]+\}/.test(out); pass++) {
    out = out.replace(/\{([a-z_]+)\}/g, (match, name) => {
      if (name in cache && pass === 0) return cache[name];
      let v;
      const gen = traffic.generated[name];
      if (gen?.digits) v = gen.prefix + String(Math.floor(rng() * 10 ** gen.digits)).padStart(gen.digits, '0');
      else if (gen) v = String(gen.min + Math.floor(rng() * (gen.max - gen.min + 1)));
      else if (traffic.pools[name]) v = pick(rng, traffic.pools[name]);
      else return match;
      cache[name] = v;
      return v;
    });
  }
  return out;
}

const MUTATIONS = [
  (s) => s.toLowerCase(),
  (s) => `${s} Thanks!`,
  (s) => s.replace(/\. /g, '.  ').replace(/,/g, ' ,'),
  (s) => `Hi, ${s.charAt(0).toLowerCase()}${s.slice(1)}`,
];

/**
 * Generate one seeded day of requests, sorted by time.
 * @param {any} traffic parsed data/traffic.json
 * @param {{seed?: number, count?: number}} [opts]
 * @returns {Array<{id: string, atMs: number, team: string, tier: number, prompt: string, pii: boolean, repeat: 'none'|'exact'|'near'}>}
 */
export function generateDay(traffic, { seed = 2026, count = 1500 } = {}) {
  const rng = mulberry32(seed);
  const teams = Object.entries(traffic.teams);
  const hours = traffic.hourWeights.map((w, h) => ({ h, w }));
  const earlier = {};
  const out = [];
  for (let i = 0; i < count; i++) {
    const team = pickWeighted(rng, teams, ([, w]) => w)[0];
    const hour = pickWeighted(rng, hours, (x) => x.w).h;
    const atMs = Math.floor((hour + rng()) * HOUR);
    const past = (earlier[team] ??= []);
    const roll = rng();
    let req;
    if (past.length > 5 && roll < traffic.duplicateRate) {
      const src = pick(rng, past);
      req = { ...src, repeat: 'exact' };
    } else if (past.length > 5 && roll < traffic.duplicateRate + traffic.nearDuplicateRate) {
      const src = pick(rng, past);
      req = { ...src, prompt: pick(rng, MUTATIONS)(src.prompt), repeat: 'near' };
    } else {
      const tpl = pickWeighted(rng, traffic.prompts.filter((p) => p.team === team), (p) => p.weight);
      req = { team, tier: tpl.tier, prompt: fill(tpl.text, traffic, rng, {}), pii: !!tpl.pii, repeat: 'none' };
      past.push(req);
    }
    out.push({ ...req, atMs });
  }
  out.sort((a, b) => a.atMs - b.atMs);
  return out.map((r, i) => ({ id: `d${String(i + 1).padStart(4, '0')}`, ...r }));
}
