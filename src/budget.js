/**
 * Per-team spending limits.
 * BudgetLedger enforces a daily EUR cap by reserving the worst-case cost BEFORE a provider is called
 * and settling to the real cost afterwards, so concurrent requests can never overspend.
 * TokenBucket enforces requests per minute.
 */
import { BudgetExceededError } from './errors.js';
import { eurToMicro, microToEur } from './pricing.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export class BudgetLedger {
  /**
   * @param {{teams: Record<string, {dailyCapEur: number}>, clock: import('./clock.js').Clock}} opts
   */
  constructor({ teams, clock }) {
    this.clock = clock;
    /** @type {Map<string, {capMicro: number, day: number, spent: number, reserved: number, overrunMicro: number}>} */
    this.teams = new Map(Object.entries(teams).map(([id, t]) => [id, {
      capMicro: eurToMicro(t.dailyCapEur), day: Math.floor(clock.now() / DAY_MS), spent: 0, reserved: 0, overrunMicro: 0,
    }]));
  }

  #acct(team) {
    const a = this.teams.get(team);
    const day = Math.floor(this.clock.now() / DAY_MS);
    if (a.day !== day) { a.day = day; a.spent = 0; a.overrunMicro = 0; }
    return a;
  }

  /**
   * Hold back `micro` of the team's budget. Throws BudgetExceededError if it does not fit.
   * Synchronous on purpose: nothing can interleave between the check and the hold.
   * @returns {{team: string, micro: number}}
   */
  reserve(team, micro) {
    const a = this.#acct(team);
    if (a.spent + a.reserved + micro > a.capMicro) {
      throw new BudgetExceededError(team, {
        capEur: microToEur(a.capMicro), spentEur: microToEur(a.spent + a.reserved), neededEur: microToEur(micro),
      });
    }
    a.reserved += micro;
    return { team, micro };
  }

  /** Replace a reservation with the real cost. */
  settle(reservation, actualMicro) {
    const a = this.#acct(reservation.team);
    a.reserved -= reservation.micro;
    a.spent += actualMicro;
    if (a.spent > a.capMicro) a.overrunMicro = a.spent - a.capMicro;
  }

  /** Give a reservation back (the call failed and nothing was billed). */
  release(reservation) {
    this.#acct(reservation.team).reserved -= reservation.micro;
  }

  /** Test and demo hook: pretend the team has already spent this much today. */
  setSpentEur(team, eur) { this.#acct(team).spent = eurToMicro(eur); }

  snapshot() {
    const out = {};
    for (const team of this.teams.keys()) {
      const a = this.#acct(team);
      out[team] = {
        capEur: microToEur(a.capMicro), spentEur: microToEur(a.spent), reservedEur: microToEur(a.reserved),
        remainingEur: microToEur(a.capMicro - a.spent - a.reserved), overrunEur: microToEur(a.overrunMicro),
      };
    }
    return out;
  }
}

export class TokenBucket {
  /** @param {{capacity: number, refillPerMinute: number, clock: import('./clock.js').Clock}} opts */
  constructor({ capacity, refillPerMinute, clock }) {
    this.capacity = capacity;
    this.refillPerMs = refillPerMinute / 60000;
    this.clock = clock;
    this.tokens = capacity;
    this.last = clock.now();
  }

  /** @returns {{ok: boolean, retryAfterMs: number, tokensLeft: number}} */
  take(n = 1) {
    const now = this.clock.now();
    this.tokens = Math.min(this.capacity, this.tokens + Math.max(0, now - this.last) * this.refillPerMs);
    this.last = now;
    if (this.tokens >= n) { this.tokens -= n; return { ok: true, retryAfterMs: 0, tokensLeft: Math.floor(this.tokens) }; }
    return { ok: false, retryAfterMs: Math.ceil((n - this.tokens) / this.refillPerMs), tokensLeft: 0 };
  }
}
