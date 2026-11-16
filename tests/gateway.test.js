import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGateway, fakeProvider, down, ask } from './helpers.js';
import { SETTINGS, TEAMS } from '../src/config.js';

const threeProviders = (overrides = {}) => ({
  'provider-a': fakeProvider(), 'provider-b': fakeProvider(), 'provider-c': fakeProvider(), ...overrides,
});

test('a request goes to the cheapest provider that meets the tier', async () => {
  const { gateway } = makeGateway({ providers: threeProviders() });
  const r = await ask(gateway, 'Classify this message: where is my parcel?', 'support', 1);
  assert.equal(r.ok, true);
  assert.deepEqual(r.entry.route, { provider: 'provider-a', model: 'a-lite' });
});

test('when the first provider keeps failing the next one answers and the app sees a normal reply', async () => {
  const a = fakeProvider(down(503));
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  const r = await ask(gateway, 'Draft a short reply about a late delivery', 'support', 1);
  assert.equal(r.status, 200);
  assert.equal(r.entry.route.provider, 'provider-b');
  assert.equal(a.calls.length, SETTINGS.attemptsPerProvider);
});

test('a request is never sent to a provider whose circuit is open', async () => {
  const a = fakeProvider(down(503));
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  for (let i = 0; i < 3; i++) await ask(gateway, `Different question number ${i} about parcels and depots`, 'support', 1);
  assert.equal(gateway.snapshot().breakers['provider-a'].state, 'open');
  const callsWhenOpened = a.calls.length;
  for (let i = 0; i < 10; i++) await ask(gateway, `Another unrelated question ${i} regarding invoices and fees`, 'support', 1);
  assert.equal(a.calls.length, callsWhenOpened);
});

test('after the cooldown one probe reaches the provider and a good answer closes the circuit again', async () => {
  let healthy = false;
  const a = fakeProvider((n, req) => (healthy ? { content: 'back', usage: { prompt_tokens: 10, completion_tokens: 5 } } : down(503)()));
  const { gateway, clock } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  for (let i = 0; i < 3; i++) await ask(gateway, `Question ${i} that is unique ${'z'.repeat(i * 5)}`, 'support', 1);
  assert.equal(gateway.snapshot().breakers['provider-a'].state, 'open');
  healthy = true;
  clock.advanceTo(clock.now() + SETTINGS.breaker.cooldownMs + 1);
  const r = await ask(gateway, 'A fresh question after the cooldown', 'support', 1);
  assert.equal(r.entry.route.provider, 'provider-a');
  assert.equal(gateway.snapshot().breakers['provider-a'].state, 'closed');
});

test('a 429 with retry-after is waited for, then the same provider is tried again', async () => {
  const { ProviderError } = await import('../src/errors.js');
  const a = fakeProvider((n) => { if (n === 1) throw new ProviderError('slow down', { status: 429, retryAfterMs: 900 }); return { content: 'ok' }; });
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  const r = await ask(gateway, 'Please summarise this ticket', 'support', 1);
  assert.equal(r.entry.route.provider, 'provider-a');
  assert.equal(r.entry.attempts[0].backoffMs, 900);
  assert.equal(gateway.snapshot().breakers['provider-a'].consecutiveFailures, 0);
});

test('a card number is redacted before the prompt reaches any provider', async () => {
  const a = fakeProvider();
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  const r = await ask(gateway, 'My card is 4111 1111 1111 1111 and my phone is +355 69 555 0142, please refund.', 'support', 1);
  const seen = JSON.stringify(a.calls);
  assert.doesNotMatch(seen, /4111/);
  assert.doesNotMatch(seen, /555 0142/);
  assert.match(seen, /\[CARD_1\]/);
  assert.deepEqual(r.entry.redactions, { email: 0, phone: 1, iban: 0, card: 1 });
});

test('the reply gets the phone back but never the card', async () => {
  const echo = fakeProvider((n, req) => ({ content: `Noted ${req.messages[0].content.match(/\[[A-Z]+_\d\]/g).join(' ')}` }));
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': echo }) });
  const r = await ask(gateway, 'Phone +39 345 555 0187 card 4111 1111 1111 1111', 'support', 1);
  const text = r.body.choices[0].message.content;
  assert.match(text, /\+39 345 555 0187/);
  assert.match(text, /\[CARD_1\]/);
});

test('the audit log records counts and never the prompt, reply or any PII', async () => {
  const { gateway } = makeGateway({ providers: threeProviders() });
  await ask(gateway, 'Email me at secret.person@example.com about card 4111 1111 1111 1111', 'support', 1);
  const line = JSON.stringify(gateway.audit.entries[0]);
  assert.doesNotMatch(line, /secret\.person|4111|Email me/);
  assert.equal(gateway.audit.entries[0].redactions.email, 1);
  for (const key of ['team', 'route', 'attempts', 'latencyMs', 'tokens', 'costEur', 'cache', 'redactions']) assert.ok(key in gateway.audit.entries[0], key);
});

test('a repeated question is served from cache, costs nothing and does not call a provider', async () => {
  const a = fakeProvider();
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  const first = await ask(gateway, 'What are the pickup hours at the Durres depot?', 'ops', 1);
  const second = await ask(gateway, 'what are the pickup hours at the durres depot', 'ops', 1);
  assert.ok(first.entry.costEur > 0);
  assert.equal(second.entry.cache, 'near');
  assert.equal(second.entry.costEur, 0);
  assert.equal(a.calls.length, 1);
});

test('the same question from another team is not answered from cache', async () => {
  const a = fakeProvider();
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  await ask(gateway, 'What are the pickup hours at the Durres depot?', 'ops', 1);
  const other = await ask(gateway, 'What are the pickup hours at the Durres depot?', 'sales', 1);
  assert.equal(other.entry.cache, 'miss');
  assert.equal(a.calls.length, 2);
});

test('a team over its budget gets a clear 402 and no provider is called', async () => {
  const a = fakeProvider();
  const teams = { ...TEAMS, sales: { ...TEAMS.sales, dailyCapEur: 0.0002 } };
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }), teams });
  gateway.ledger.setSpentEur('sales', 0.00019);
  const r = await ask(gateway, 'Write a quote email for 20 pallets to Bari', 'sales', 2);
  assert.equal(r.status, 402);
  assert.equal(r.body.error.code, 'budget_exceeded');
  assert.match(r.body.error.message, /sales/);
  assert.equal(a.calls.length, 0);
});

test('concurrent requests from one team never push its spend past the cap', async () => {
  const teams = { ...TEAMS, ops: { ...TEAMS.ops, dailyCapEur: 0.002, rpm: 1000 } };
  const { gateway } = makeGateway({ providers: threeProviders(), teams });
  const results = await Promise.all(Array.from({ length: 120 }, (_, i) => ask(gateway, `Unique concurrent prompt number ${i} ${'q'.repeat(i)}`, 'ops', 1)));
  const spent = results.reduce((s, r) => s + r.entry.costEur, 0);
  assert.ok(spent <= 0.002, `spent ${spent}`);
  assert.ok(results.some((r) => r.body.error?.code === 'budget_exceeded'));
  assert.ok(results.some((r) => r.ok));
  assert.ok(gateway.snapshot().budgets.ops.spentEur <= 0.002);
});

test('a team over its requests-per-minute limit gets a 429 with a retry time', async () => {
  const teams = { ...TEAMS, ops: { ...TEAMS.ops, rpm: 2 } };
  const { gateway } = makeGateway({ providers: threeProviders(), teams });
  await ask(gateway, 'one unique question about trucks', 'ops');
  await ask(gateway, 'two unique question about ports', 'ops');
  const r = await ask(gateway, 'three unique question about fees', 'ops');
  assert.equal(r.status, 429);
  assert.ok(r.body.error.retry_after_ms > 0);
});

test('when every provider is down the app gets a 502 instead of a hang', async () => {
  const dead = () => fakeProvider(down(500));
  const { gateway } = makeGateway({ providers: { 'provider-a': dead(), 'provider-b': dead(), 'provider-c': dead() } });
  const r = await ask(gateway, 'Anything at all that is new', 'support', 1);
  assert.equal(r.status, 502);
  assert.equal(r.body.error.code, 'upstream_unavailable');
});

test('a request never runs past its overall deadline', async () => {
  const { ProviderError } = await import('../src/errors.js');
  const ref = {};
  const slow = { async call(req, { timeoutMs }) { await ref.clock.sleep(timeoutMs); throw new ProviderError('timeout', { kind: 'timeout' }); } };
  const { gateway, clock } = makeGateway({
    providers: { 'provider-a': slow, 'provider-b': slow, 'provider-c': slow },
    settings: { ...SETTINGS, deadlineMs: 6000, attemptTimeoutMs: 4000 },
  });
  ref.clock = clock;
  const r = await ask(gateway, 'Never answered question', 'support', 1);
  assert.equal(r.status, 504);
  assert.ok(clock.now() <= 6000, `took ${clock.now()}`);
});

test('invalid input is rejected with a 400 or 403 and never reaches a provider', async () => {
  const a = fakeProvider();
  const { gateway } = makeGateway({ providers: threeProviders({ 'provider-a': a }) });
  assert.equal((await gateway.handle({ team: 'support', tier: 1 })).status, 400);
  assert.equal((await gateway.handle({ team: 'support', prompt: 'hi', tier: 9 })).status, 400);
  assert.equal((await ask(gateway, 'hello', 'marketing')).status, 403);
  assert.equal(a.calls.length, 0);
});
