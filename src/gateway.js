/**
 * The gateway: one `handle()` call runs the whole pipeline
 * rate limit -> redact -> cache -> route -> (budget reserve -> provider call with retries) -> audit.
 * All time goes through an injected clock and all providers are injected, so the same code runs in Node,
 * in the browser demo and in tests.
 */
import { MODELS, TEAMS, SETTINGS, TIERS } from './config.js';
import { realClock } from './clock.js';
import { CircuitBreaker } from './breaker.js';
import { BudgetLedger, TokenBucket } from './budget.js';
import { ResponseCache } from './cache.js';
import { AuditLog } from './audit.js';
import { createRedactor, restore } from './redact.js';
import { planRoute } from './router.js';
import { withRetry } from './retry.js';
import { costMicro, estimateTokens, microToEur } from './pricing.js';
import {
  GatewayError, InvalidRequestError, UnknownTeamError, RateLimitedError, BudgetExceededError,
  AllProvidersFailedError, DeadlineExceededError, ProviderError, isRetryableProviderError, countsAgainstProvider,
} from './errors.js';

/**
 * @typedef {{call: (request: {model: string, messages: {role: string, content: string}[], max_tokens: number}, ctx: {timeoutMs: number}) =>
 *   Promise<{content: string, usage?: {prompt_tokens: number, completion_tokens: number}}>}} Provider
 * @typedef {{team: string, messages?: {role: string, content: string}[], prompt?: string, tier?: number|string, maxTokens?: number, id?: string}} GatewayRequest
 */

function resolveTier(tier) {
  const t = typeof tier === 'string' && tier in TIERS ? TIERS[tier] : Number(tier ?? 1);
  if (![1, 2, 3].includes(t)) throw new InvalidRequestError('Quality tier must be 1 (basic), 2 (standard) or 3 (careful).');
  return t;
}

function resolveMessages(input) {
  const messages = input.messages ?? (typeof input.prompt === 'string' ? [{ role: 'user', content: input.prompt }] : null);
  if (!Array.isArray(messages) || !messages.length) throw new InvalidRequestError('Send "messages" (or "prompt") with at least one message.');
  for (const m of messages) {
    if (typeof m?.role !== 'string' || typeof m?.content !== 'string' || !m.content.trim()) {
      throw new InvalidRequestError('Every message needs a role and non-empty text content.');
    }
  }
  return messages;
}

export class Gateway {
  #seq = 0;

  /**
   * @param {object} opts
   * @param {Record<string, Provider>} opts.providers
   * @param {import('./config.js').Model[]} [opts.models]
   * @param {typeof TEAMS} [opts.teams]
   * @param {typeof SETTINGS} [opts.settings]
   * @param {import('./clock.js').Clock} [opts.clock]
   * @param {() => number} [opts.rng] used for backoff jitter
   * @param {(line: string) => void} [opts.auditSink]
   */
  constructor({ providers, models = MODELS, teams = TEAMS, settings = SETTINGS, clock = realClock, rng = Math.random, auditSink }) {
    this.providers = providers;
    this.models = models.filter((m) => m.provider in providers);
    this.teams = teams;
    this.settings = settings;
    this.clock = clock;
    this.rng = rng;
    this.audit = new AuditLog({ sink: auditSink });
    this.ledger = new BudgetLedger({ teams, clock });
    this.cache = new ResponseCache({ clock, ...settings.cache });
    this.breakers = Object.fromEntries(Object.keys(providers).map((id) => [id, new CircuitBreaker({ clock, ...settings.breaker })]));
    this.buckets = Object.fromEntries(Object.entries(teams).map(([id, t]) => [id, new TokenBucket({ capacity: t.rpm, refillPerMinute: t.rpm, clock })]));
  }

  /**
   * Run one request. Never throws for expected failures: the result says what happened.
   * @param {GatewayRequest} input
   * @returns {Promise<{ok: boolean, status: number, body: object, entry: object, trace: object[]}>}
   */
  async handle(input) {
    const clock = this.clock;
    const start = clock.now();
    /** @type {object[]} */
    const trace = [];
    const log = (kind, data = {}) => trace.push({ t: clock.now() - start, kind, ...data });
    const entry = {
      id: input?.id ?? `req_${String(++this.#seq).padStart(5, '0')}`, ts: start, team: input?.team ?? null, tier: null,
      status: 'ok', route: null, attempts: [], skipped: [], cache: 'miss', redactions: {}, tokens: { in: 0, out: 0 },
      costEur: 0, latencyMs: 0,
    };
    let body;
    let status = 200;
    try {
      body = await this.#run(input, entry, log, start);
    } catch (err) {
      const e = err instanceof GatewayError ? err : new GatewayError('Internal gateway error.', { status: 500, code: 'internal_error' });
      if (!(err instanceof GatewayError)) log('internal_error', { message: String(err?.message ?? err) });
      status = e.status;
      entry.status = 'error';
      entry.errorCode = e.code;
      body = { error: { message: e.message, type: e.name, code: e.code, ...(e.retryAfterMs != null && { retry_after_ms: e.retryAfterMs }) } };
      log('error', { code: e.code, message: e.message });
    }
    entry.latencyMs = clock.now() - start;
    if (body.gateway) body.gateway.latencyMs = entry.latencyMs;
    this.audit.record(entry);
    return { ok: status === 200, status, body, entry, trace };
  }

  async #run(input, entry, log, start) {
    const team = input?.team;
    const policy = this.teams[team];
    if (!policy) throw new UnknownTeamError(team);
    const messages = resolveMessages(input);
    const tier = resolveTier(input.tier);
    const maxTokens = input.maxTokens ?? this.settings.maxTokens;
    entry.tier = tier;

    const bucket = this.buckets[team].take(1);
    if (!bucket.ok) { log('rate_limit', { ok: false, retryAfterMs: bucket.retryAfterMs }); throw new RateLimitedError(team, bucket.retryAfterMs); }
    log('rate_limit', { ok: true, tokensLeft: bucket.tokensLeft });

    const redactor = createRedactor();
    const safe = messages.map((m) => ({ role: m.role, content: redactor.apply(m.content) }));
    entry.redactions = { ...redactor.counts };
    log('redact', { counts: { ...redactor.counts }, total: Object.values(redactor.counts).reduce((a, b) => a + b, 0), sent: safe.map((m) => m.content).join('\n').slice(0, 600) });

    const text = safe.map((m) => m.content).join('\n');
    const promptTokens = estimateTokens(text);
    entry.tokens.in = promptTokens;

    const hit = this.cache.lookup(team, tier, text);
    log('cache', { result: hit ? hit.kind : 'miss', similarity: hit ? Number(hit.similarity.toFixed(3)) : null });
    if (hit) {
      entry.cache = hit.kind;
      entry.route = { provider: 'cache', model: hit.value.model };
      entry.tokens.out = hit.value.completionTokens;
      log('done', { source: 'cache', costEur: 0 });
      return this.#reply(hit.value.content, redactor, entry, hit.value.model, { prompt_tokens: promptTokens, completion_tokens: hit.value.completionTokens }, log);
    }

    const chain = planRoute({ models: this.models, team, policy, tier, promptTokens, maxTokens });
    log('route_plan', { tier, chain: chain.map((m) => `${m.provider}/${m.id}`) });

    const deadlineAt = start + this.settings.deadlineMs;
    const failedProviders = new Set();
    let budgetBlock = null;
    let timedOut = false;

    for (const model of chain) {
      if (failedProviders.has(model.provider)) continue;
      if (this.clock.now() >= deadlineAt) { timedOut = true; break; }
      const breaker = this.breakers[model.provider];
      if (!breaker.canRequest()) {
        entry.skipped.push({ provider: model.provider, model: model.id, reason: 'circuit_open' });
        log('skip', { provider: model.provider, model: model.id, reason: 'circuit_open', reopensInMs: breaker.snapshot().reopensInMs });
        continue;
      }
      try {
        const result = await this.#callWithRetries(model, safe, maxTokens, team, entry, log, deadlineAt);
        const usage = result.usage ?? { prompt_tokens: promptTokens, completion_tokens: estimateTokens(result.content) };
        const micro = costMicro(model, usage);
        // The reservation was already settled inside the attempt; record the cost on the entry.
        entry.costEur = microToEur(micro);
        entry.tokens = { in: usage.prompt_tokens, out: usage.completion_tokens };
        entry.route = { provider: model.provider, model: model.id };
        this.cache.store(team, tier, text, { content: result.content, model: model.id, completionTokens: usage.completion_tokens });
        log('done', { source: `${model.provider}/${model.id}`, costEur: entry.costEur });
        return this.#reply(result.content, redactor, entry, model.id, usage, log);
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          budgetBlock = err;
          log('budget', { ok: false, provider: model.provider, model: model.id, neededEur: err.details.neededEur });
          continue;
        }
        failedProviders.add(model.provider);
        if (this.clock.now() >= deadlineAt) timedOut = true;
      }
    }
    if (!entry.attempts.length && budgetBlock) throw budgetBlock;
    if (timedOut) throw new DeadlineExceededError(this.settings.deadlineMs);
    throw new AllProvidersFailedError(
      budgetBlock ? 'Providers failed, and the remaining fallback did not fit in the team budget.' : undefined,
    );
  }

  async #callWithRetries(model, messages, maxTokens, team, entry, log, deadlineAt) {
    const { clock, settings } = this;
    const provider = this.providers[model.provider];
    const breaker = this.breakers[model.provider];
    const worst = model.worstCaseMicro;
    const noteBreaker = (before) => {
      const after = breaker.state;
      if (after !== before) log('circuit', { provider: model.provider, from: before, to: after });
    };

    return withRetry(async (attempt) => {
      let reservation;
      try {
        reservation = this.ledger.reserve(team, worst);
      } catch (err) {
        breaker.recordNeutral();
        throw err;
      }
      log('budget', { ok: true, provider: model.provider, model: model.id, reservedEur: microToEur(worst) });
      const timeoutMs = Math.max(1, Math.min(settings.attemptTimeoutMs, deadlineAt - clock.now()));
      const t0 = clock.now();
      const before = breaker.state;
      try {
        const result = await provider.call({ model: model.upstream ?? model.id, messages, max_tokens: maxTokens }, { timeoutMs });
        const usage = result.usage ?? { prompt_tokens: entry.tokens.in, completion_tokens: estimateTokens(result.content) };
        this.ledger.settle(reservation, costMicro(model, usage));
        breaker.recordSuccess();
        entry.attempts.push({ provider: model.provider, model: model.id, outcome: 'ok', ms: clock.now() - t0, backoffMs: 0 });
        log('attempt', { n: attempt, provider: model.provider, model: model.id, outcome: 'ok', ms: clock.now() - t0 });
        noteBreaker(before);
        return result;
      } catch (err) {
        this.ledger.release(reservation);
        const outcome = err instanceof ProviderError ? (err.kind === 'http' ? `http_${err.status}` : err.kind) : 'error';
        if (countsAgainstProvider(err)) breaker.recordFailure(); else breaker.recordNeutral();
        entry.attempts.push({ provider: model.provider, model: model.id, outcome, ms: clock.now() - t0, backoffMs: 0 });
        log('attempt', { n: attempt, provider: model.provider, model: model.id, outcome, ms: clock.now() - t0 });
        noteBreaker(before);
        throw err;
      }
    }, {
      clock, rng: this.rng, deadlineAt,
      maxAttempts: settings.attemptsPerProvider, baseMs: settings.baseBackoffMs, maxMs: settings.maxBackoffMs,
      maxRetryAfterMs: settings.maxRetryAfterMs,
      isRetryable: isRetryableProviderError,
      shouldContinue: () => breaker.canRequest(),
      onRetry: ({ delayMs, source }) => {
        entry.attempts[entry.attempts.length - 1].backoffMs = delayMs;
        log('backoff', { provider: model.provider, delayMs, source });
      },
    });
  }

  #reply(content, redactor, entry, modelId, usage, log) {
    const restored = restore(content, redactor.map);
    if (restored !== content) log('restore', { note: 'emails and phone numbers put back in the reply; cards and IBANs never are' });
    return {
      id: `chatcmpl-${entry.id}`,
      object: 'chat.completion',
      created: Math.floor(entry.ts / 1000),
      model: modelId,
      choices: [{ index: 0, message: { role: 'assistant', content: restored }, finish_reason: 'stop' }],
      usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
      gateway: {
        team: entry.team, route: entry.route, cache: entry.cache, attempts: entry.attempts.length,
        costEur: entry.costEur, redactions: entry.redactions, latencyMs: 0,
      },
    };
  }

  /** Live state for the dashboard: circuit breakers and budgets. */
  snapshot() {
    return {
      breakers: Object.fromEntries(Object.entries(this.breakers).map(([id, b]) => [id, b.snapshot()])),
      budgets: this.ledger.snapshot(),
    };
  }
}
