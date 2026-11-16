/** Routing policy: the cheapest model that meets the quality tier, then the rest as the fallback chain. */
import { worstCaseMicro } from './pricing.js';
import { NoRouteError } from './errors.js';

/**
 * @param {object} args
 * @param {import('./config.js').Model[]} args.models
 * @param {string} args.team
 * @param {{minTier: number, allowedProviders: string[]|null}} args.policy
 * @param {number} args.tier requested quality tier
 * @param {number} args.promptTokens
 * @param {number} args.maxTokens
 * @returns {Array<import('./config.js').Model & {worstCaseMicro: number}>} cheapest first
 */
export function planRoute({ models, team, policy, tier, promptTokens, maxTokens }) {
  const needed = Math.max(tier, policy.minTier);
  const chain = models
    .filter((m) => m.quality >= needed && (!policy.allowedProviders || policy.allowedProviders.includes(m.provider)))
    .map((m) => ({ ...m, worstCaseMicro: worstCaseMicro(m, promptTokens, maxTokens) }))
    .sort((a, b) => a.worstCaseMicro - b.worstCaseMicro || a.id.localeCompare(b.id));
  if (!chain.length) throw new NoRouteError(team, needed);
  return chain;
}
