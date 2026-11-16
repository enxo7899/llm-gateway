/** Circuit breaker for one provider: closed -> open -> half-open -> closed. */

export class CircuitBreaker {
  #state = 'closed';
  #failures = 0;
  #openedAt = 0;
  #probes = 0;

  /**
   * @param {{clock: import('./clock.js').Clock, failureThreshold: number, cooldownMs: number, halfOpenMax?: number}} opts
   */
  constructor({ clock, failureThreshold, cooldownMs, halfOpenMax = 1 }) {
    this.clock = clock;
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.halfOpenMax = halfOpenMax;
  }

  /** @returns {'closed'|'open'|'half-open'} */
  get state() {
    if (this.#state === 'open' && this.clock.now() >= this.#openedAt + this.cooldownMs) {
      this.#state = 'half-open';
      this.#probes = 0;
    }
    return this.#state;
  }

  /**
   * Ask permission to send one request. In half-open this hands out a limited number of probes.
   * Every true answer must be followed by recordSuccess, recordFailure or recordNeutral.
   */
  canRequest() {
    const s = this.state;
    if (s === 'closed') return true;
    if (s === 'open') return false;
    if (this.#probes < this.halfOpenMax) { this.#probes++; return true; }
    return false;
  }

  recordSuccess() {
    if (this.state === 'half-open') this.#probes = Math.max(0, this.#probes - 1);
    this.#state = 'closed';
    this.#failures = 0;
  }

  recordFailure() {
    if (this.state === 'half-open') { this.#trip(); return; }
    if (++this.#failures >= this.failureThreshold) this.#trip();
  }

  /** The request ended without telling us whether the provider is healthy (for example a 429). */
  recordNeutral() {
    if (this.state === 'half-open') this.#probes = Math.max(0, this.#probes - 1);
  }

  #trip() {
    this.#state = 'open';
    this.#openedAt = this.clock.now();
    this.#probes = 0;
    this.#failures = 0;
  }

  snapshot() {
    const state = this.state;
    return {
      state,
      consecutiveFailures: this.#failures,
      reopensInMs: state === 'open' ? Math.max(0, this.#openedAt + this.cooldownMs - this.clock.now()) : 0,
    };
  }
}
