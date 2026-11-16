import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BudgetLedger, TokenBucket } from '../src/budget.js';
import { virtualClock } from '../src/clock.js';
import { BudgetExceededError } from '../src/errors.js';

test('a request that would pass the daily cap is blocked with a clear message', () => {
  const clock = virtualClock(0);
  const ledger = new BudgetLedger({ teams: { sales: { dailyCapEur: 0.001 } }, clock });
  ledger.settle(ledger.reserve('sales', 900), 900);
  assert.throws(() => ledger.reserve('sales', 200), (e) => {
    assert.ok(e instanceof BudgetExceededError);
    assert.equal(e.status, 402);
    assert.match(e.message, /Daily budget for team "sales" would be exceeded/);
    assert.match(e.message, /Blocked before any provider was called/);
    return true;
  });
});

test('unused reservation is returned when a call fails', () => {
  const ledger = new BudgetLedger({ teams: { ops: { dailyCapEur: 0.001 } }, clock: virtualClock(0) });
  const r = ledger.reserve('ops', 1000);
  assert.throws(() => ledger.reserve('ops', 1));
  ledger.release(r);
  assert.doesNotThrow(() => ledger.reserve('ops', 1000));
});

test('the budget resets at midnight UTC', () => {
  const clock = virtualClock(0);
  const ledger = new BudgetLedger({ teams: { ops: { dailyCapEur: 0.001 } }, clock });
  ledger.settle(ledger.reserve('ops', 1000), 1000);
  assert.throws(() => ledger.reserve('ops', 1));
  clock.advanceTo(24 * 3600 * 1000);
  assert.doesNotThrow(() => ledger.reserve('ops', 1000));
});

test('a team can never spend past its daily cap even under concurrent requests', async () => {
  const clock = virtualClock(0);
  const ledger = new BudgetLedger({ teams: { support: { dailyCapEur: 0.005 } }, clock });
  const costEach = 700;
  const outcomes = await Promise.all(Array.from({ length: 200 }, async () => {
    let res;
    try { res = ledger.reserve('support', costEach); } catch { return 'blocked'; }
    await clock.sleep(10 + Math.floor(Math.random() * 50));
    ledger.settle(res, costEach);
    return 'spent';
  }));
  const spent = outcomes.filter((o) => o === 'spent').length;
  assert.equal(spent, Math.floor(5000 / costEach));
  assert.ok(ledger.snapshot().support.spentEur <= 0.005);
});

test('the requests-per-minute bucket blocks bursts and refills over time', () => {
  const clock = virtualClock(0);
  const bucket = new TokenBucket({ capacity: 3, refillPerMinute: 3, clock });
  assert.ok(bucket.take().ok && bucket.take().ok && bucket.take().ok);
  const blocked = bucket.take();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterMs, 20000);
  clock.advanceTo(20000);
  assert.ok(bucket.take().ok);
});
