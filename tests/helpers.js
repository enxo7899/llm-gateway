import { virtualClock } from '../src/clock.js';
import { Gateway } from '../src/gateway.js';
import { ProviderError } from '../src/errors.js';
import { MODELS, TEAMS, SETTINGS } from '../src/config.js';

/** A scripted provider: `behave(callNumber, request)` returns {content} or throws. Records every request it receives. */
export function fakeProvider(behave = (n, req) => ({ content: `ok from ${req.model}`, usage: { prompt_tokens: 100, completion_tokens: 50 } }), clock) {
  const p = {
    calls: [],
    async call(req, ctx) {
      p.calls.push(req);
      if (clock) await clock.sleep(100);
      return behave(p.calls.length, req, ctx);
    },
  };
  return p;
}

export const down = (status = 503) => () => { throw new ProviderError(`${status}`, { status }); };

export function makeGateway({ providers, teams = TEAMS, settings = SETTINGS, models = MODELS, rng = () => 0.5 } = {}) {
  const clock = virtualClock(0);
  const wrapped = {};
  for (const [id, p] of Object.entries(providers)) wrapped[id] = p;
  const gateway = new Gateway({ providers: wrapped, models, teams, settings, clock, rng });
  return { gateway, clock };
}

export const ask = (gateway, prompt, team = 'support', tier = 1) => gateway.handle({ team, prompt, tier });
