/** Clocks. The gateway only ever reads time through one of these, so tests and the simulator can use virtual time. */

/** @typedef {{now: () => number, sleep: (ms: number) => Promise<void>}} Clock */

/** @type {Clock} */
export const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

/**
 * A clock where sleeping just moves time forward. Deterministic and instant.
 * @param {number} [startMs]
 * @returns {Clock & {advanceTo: (ms: number) => void, set: (ms: number) => void}}
 */
export function virtualClock(startMs = 0) {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms) => { t += Math.max(0, ms); },
    advanceTo: (ms) => { if (ms > t) t = ms; },
    set: (ms) => { t = ms; },
  };
}
