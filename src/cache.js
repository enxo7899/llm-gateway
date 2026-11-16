/**
 * Response cache: exact match plus a near-duplicate match (normalised text and character
 * 3-gram Jaccard similarity, no embeddings). Entries are scoped to one team and one quality tier,
 * so one team can never be served another team's answer. Entries expire after a TTL.
 */

/** Lowercase, drop punctuation, collapse whitespace. */
export function normalise(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\[\]_ ]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** @param {string} text @param {number} [n] */
export function ngrams(text, n = 3) {
  const padded = ` ${text} `;
  const set = new Set();
  for (let i = 0; i + n <= padded.length; i++) set.add(padded.slice(i, i + n));
  return set;
}

/** Jaccard similarity of two sets, 0..1. */
export function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

const numbersOf = (norm) => (norm.match(/\d+/g) ?? []).join(',');

export class ResponseCache {
  /**
   * @param {{clock: import('./clock.js').Clock, ttlMs: number, nearThreshold: number, maxEntriesPerTeam: number}} opts
   */
  constructor({ clock, ttlMs, nearThreshold, maxEntriesPerTeam }) {
    this.clock = clock;
    this.ttlMs = ttlMs;
    this.nearThreshold = nearThreshold;
    this.maxEntriesPerTeam = maxEntriesPerTeam;
    /** @type {Map<string, Map<string, object>>} team -> (exact key -> entry) */
    this.teams = new Map();
  }

  #bucket(team) {
    let b = this.teams.get(team);
    if (!b) { b = new Map(); this.teams.set(team, b); }
    return b;
  }

  /**
   * @param {string} team
   * @param {number} tier
   * @param {string} text redacted prompt text
   * @returns {{kind: 'exact'|'near', similarity: number, value: any} | null}
   */
  lookup(team, tier, text) {
    const bucket = this.#bucket(team);
    const now = this.clock.now();
    const exactKey = `${tier}|${text}`;
    const exact = bucket.get(exactKey);
    if (exact && exact.team === team && exact.expires > now) return { kind: 'exact', similarity: 1, value: exact.value };

    const norm = normalise(text);
    const grams = ngrams(norm);
    const nums = numbersOf(norm);
    let best = null;
    for (const [key, e] of bucket) {
      if (e.expires <= now) { bucket.delete(key); continue; }
      if (e.team !== team || e.tier !== tier || e.nums !== nums) continue;
      if (Math.abs(e.norm.length - norm.length) > 0.25 * Math.max(e.norm.length, norm.length)) continue;
      const sim = e.norm === norm ? 1 : jaccard(grams, e.grams);
      if (sim >= this.nearThreshold && (!best || sim > best.similarity)) best = { kind: 'near', similarity: sim, value: e.value };
    }
    return best;
  }

  /** @param {string} team @param {number} tier @param {string} text @param {any} value */
  store(team, tier, text, value) {
    const bucket = this.#bucket(team);
    const norm = normalise(text);
    const key = `${tier}|${text}`;
    bucket.delete(key);
    bucket.set(key, { team, tier, norm, grams: ngrams(norm), nums: numbersOf(norm), value, expires: this.clock.now() + this.ttlMs });
    while (bucket.size > this.maxEntriesPerTeam) bucket.delete(bucket.keys().next().value);
  }

  size(team) { return this.#bucket(team).size; }
  clear() { this.teams.clear(); }
}
