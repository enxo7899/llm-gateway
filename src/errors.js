/** Error types. Gateway errors carry an HTTP status and a stable machine-readable code. */

export class GatewayError extends Error {
  /**
   * @param {string} message human-readable, safe to show to the calling app
   * @param {{status: number, code: string, retryAfterMs?: number, details?: object}} info
   */
  constructor(message, { status, code, retryAfterMs, details }) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.details = details;
  }
}

export class InvalidRequestError extends GatewayError {
  constructor(message) { super(message, { status: 400, code: 'invalid_request' }); }
}

export class UnknownTeamError extends GatewayError {
  constructor(team) { super(`Unknown team "${team}".`, { status: 403, code: 'unknown_team' }); }
}

export class RateLimitedError extends GatewayError {
  constructor(team, retryAfterMs) {
    super(`Team "${team}" is over its requests-per-minute limit. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`, {
      status: 429, code: 'rate_limited', retryAfterMs,
    });
  }
}

export class BudgetExceededError extends GatewayError {
  /** @param {string} team @param {{capEur: number, spentEur: number, neededEur: number}} d */
  constructor(team, d) {
    super(
      `Daily budget for team "${team}" would be exceeded: EUR ${d.spentEur.toFixed(4)} of EUR ${d.capEur.toFixed(2)} spent today, ` +
      `and this request needs up to EUR ${d.neededEur.toFixed(4)}. Blocked before any provider was called. The budget resets at 00:00 UTC.`,
      { status: 402, code: 'budget_exceeded', details: d },
    );
  }
}

export class NoRouteError extends GatewayError {
  constructor(team, tier) {
    super(`No model allowed for team "${team}" meets quality tier ${tier}.`, { status: 422, code: 'no_route' });
  }
}

export class AllProvidersFailedError extends GatewayError {
  constructor(message = 'Every eligible provider failed or was unavailable.') {
    super(message, { status: 502, code: 'upstream_unavailable' });
  }
}

export class DeadlineExceededError extends GatewayError {
  constructor(deadlineMs) {
    super(`The request deadline of ${deadlineMs} ms passed before any provider answered.`, { status: 504, code: 'deadline_exceeded' });
  }
}

/** Raised by a provider adapter. `kind` is "http", "timeout" or "network". */
export class ProviderError extends Error {
  /** @param {string} message @param {{status?: number, kind?: 'http'|'timeout'|'network', retryAfterMs?: number}} [info] */
  constructor(message, { status = 0, kind = 'http', retryAfterMs } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Errors worth another attempt: server faults, timeouts, network faults and 429. */
export function isRetryableProviderError(err) {
  return err instanceof ProviderError && (err.kind !== 'http' || err.status === 429 || err.status >= 500);
}

/** Errors that say the provider itself is unhealthy (429 only means "slow down"). */
export function countsAgainstProvider(err) {
  return err instanceof ProviderError && (err.kind !== 'http' || err.status >= 500);
}
