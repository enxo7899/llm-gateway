import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreaker } from '../src/breaker.js';
import { virtualClock } from '../src/clock.js';

const make = () => {
  const clock = virtualClock(0);
  return { clock, b: new CircuitBreaker({ clock, failureThreshold: 3, cooldownMs: 1000 }) };
};

test('the circuit opens after the configured number of consecutive failures', () => {
  const { b } = make();
  b.recordFailure(); b.recordFailure();
  assert.equal(b.state, 'closed');
  b.recordFailure();
  assert.equal(b.state, 'open');
  assert.equal(b.canRequest(), false);
});

test('a success in between resets the failure count', () => {
  const { b } = make();
  b.recordFailure(); b.recordFailure(); b.recordSuccess(); b.recordFailure(); b.recordFailure();
  assert.equal(b.state, 'closed');
});

test('after the cooldown the circuit lets exactly one probe through', () => {
  const { b, clock } = make();
  for (let i = 0; i < 3; i++) b.recordFailure();
  clock.advanceTo(1000);
  assert.equal(b.state, 'half-open');
  assert.equal(b.canRequest(), true);
  assert.equal(b.canRequest(), false);
});

test('a successful probe closes the circuit and a failed probe reopens it for a fresh cooldown', () => {
  const { b, clock } = make();
  for (let i = 0; i < 3; i++) b.recordFailure();
  clock.advanceTo(1000);
  b.canRequest(); b.recordFailure();
  assert.equal(b.state, 'open');
  clock.advanceTo(1999);
  assert.equal(b.state, 'open');
  clock.advanceTo(2000);
  b.canRequest(); b.recordSuccess();
  assert.equal(b.state, 'closed');
  assert.equal(b.canRequest(), true);
});
