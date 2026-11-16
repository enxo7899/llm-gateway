import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../server/server.js';
import { createHttpProvider, parseRetryAfter } from '../server/upstream.js';
import { TEAMS } from '../src/config.js';

let upstream, gwServer, upstreamHits, gwBase, upstreamMode = 'ok', seenBodies = [];

const listen = (srv) => new Promise((res) => srv.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${srv.address().port}`)));

before(async () => {
  upstreamHits = 0;
  upstream = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      upstreamHits++;
      seenBodies.push({ auth: req.headers.authorization, body: JSON.parse(b) });
      if (upstreamMode === 'rate') { res.writeHead(429, { 'retry-after': '1' }); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Reply: ' + JSON.parse(b).messages[0].content } }], usage: { prompt_tokens: 20, completion_tokens: 10 } }));
    });
  });
  const upUrl = await listen(upstream);
  const providers = { 'provider-a': createHttpProvider({ url: upUrl + '/v1/chat/completions', apiKey: 'test-key' }) };
  const teams = { ...TEAMS, ops: { ...TEAMS.ops, rpm: 3 } };
  gwServer = createServer({ gateway: new Gateway({ providers, teams, auditSink: () => {} }) });
  gwBase = await listen(gwServer);
});

after(() => { upstream.close(); gwServer.close(); });

const post = (body, headers = {}) => fetch(gwBase + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('the HTTP endpoint answers in chat-completions shape and the upstream never sees PII or the team name', async () => {
  const res = await post({ messages: [{ role: 'user', content: 'Mail ana@example.com, card 4111 1111 1111 1111' }] }, { 'x-team': 'support' });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.object, 'chat.completion');
  assert.match(json.choices[0].message.content, /ana@example\.com/);
  assert.doesNotMatch(json.choices[0].message.content, /4111/);
  assert.equal(seenBodies.at(-1).auth, 'Bearer test-key');
  assert.doesNotMatch(JSON.stringify(seenBodies.at(-1).body), /ana@|4111|support/);
});

test('a request without a team gets 401 and a rate-limited team gets 429 with a retry-after header', async () => {
  assert.equal((await post({ messages: [{ role: 'user', content: 'hi' }] })).status, 401);
  for (let i = 0; i < 3; i++) await post({ messages: [{ role: 'user', content: `ops question ${i} about trucks` }] }, { 'x-team': 'ops' });
  const res = await post({ messages: [{ role: 'user', content: 'ops question four' }] }, { 'x-team': 'ops' });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) >= 1);
});

test('the status and summary endpoints expose breaker state and audit totals', async () => {
  const status = await (await fetch(gwBase + '/v1/gateway/status')).json();
  assert.equal(status.breakers['provider-a'].state, 'closed');
  const summary = await (await fetch(gwBase + '/v1/gateway/summary')).json();
  assert.ok(summary.requests >= 1);
});

test('Retry-After headers in seconds or as a date are understood', () => {
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4000), 6000);
  assert.equal(parseRetryAfter('nonsense'), undefined);
});

test('an unreachable upstream is reported as a 502 by the gateway, not a crash', async () => {
  const dead = createHttpProvider({ url: 'http://127.0.0.1:1/v1/chat/completions' });
  const gw = new Gateway({ providers: { 'provider-a': dead }, auditSink: () => {}, rng: () => 0 });
  const r = await gw.handle({ team: 'support', prompt: 'hello there', tier: 1 });
  assert.equal(r.status, 502);
});
