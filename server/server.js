/**
 * HTTP front end: POST /v1/chat/completions (chat-completions style), plus /healthz, /v1/gateway/status and /v1/gateway/summary.
 * Binds to 127.0.0.1 unless HOST is set. Provider URLs and keys come from env vars (see README).
 */
import http from 'node:http';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { aggregate } from '../src/audit.js';
import { realClock } from '../src/clock.js';
import { MODELS, TEAMS } from '../src/config.js';
import { createSimProviders } from '../src/sim.js';
import { providersFromEnv } from './upstream.js';

const MAX_BODY = 1_000_000;

/** Team keys: TEAM_KEYS="support:key1,sales:key2". Without it the x-team header is trusted (local development only). */
export function parseTeamKeys(raw) {
  if (!raw) return null;
  return Object.fromEntries(raw.split(',').map((p) => p.trim().split(':')).filter((p) => p.length === 2));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Request body too large.'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * @param {{gateway: Gateway, teamKeys?: Record<string, string>|null}} opts
 */
export function createServer({ gateway, teamKeys = null }) {
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const teamOf = (req) => {
    if (!teamKeys) return req.headers['x-team'];
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    return Object.entries(teamKeys).find(([, k]) => k === token)?.[0];
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/v1/gateway/status') return json(res, 200, gateway.snapshot());
      if (req.method === 'GET' && url.pathname === '/v1/gateway/summary') {
        return json(res, 200, aggregate(gateway.audit.entries, { teams: Object.keys(gateway.teams), providers: Object.keys(gateway.providers) }));
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const team = teamOf(req);
        if (!team) return json(res, 401, { error: { code: 'unauthorized', message: 'Missing or unknown team credentials.' } });
        let payload;
        try { payload = JSON.parse(await readBody(req)); } catch (e) {
          if (e.status === 413) return json(res, 413, { error: { code: 'too_large', message: e.message } });
          return json(res, 400, { error: { code: 'invalid_json', message: 'Body must be JSON.' } });
        }
        const tier = req.headers['x-quality-tier'] ?? payload.quality_tier ?? 1;
        const result = await gateway.handle({ team, messages: payload.messages, tier, maxTokens: payload.max_tokens });
        const headers = {
          'x-gateway-cache': result.entry.cache,
          'x-gateway-cost-eur': String(result.entry.costEur),
          ...(result.body.error?.retry_after_ms != null && { 'retry-after': String(Math.ceil(result.body.error.retry_after_ms / 1000)) }),
        };
        return json(res, result.status, result.body, headers);
      }
      return json(res, 404, { error: { code: 'not_found', message: 'Unknown route.' } });
    } catch (err) {
      return json(res, 500, { error: { code: 'internal_error', message: 'Internal error.' } });
    }
  });
}

/** Build a gateway from environment variables. GATEWAY_SIMULATE=1 uses offline simulated providers. */
export function gatewayFromEnv(env = process.env) {
  const models = env.GATEWAY_MODELS_FILE ? JSON.parse(readFileSync(env.GATEWAY_MODELS_FILE, 'utf8')) : MODELS;
  const auditSink = env.GATEWAY_AUDIT_FILE ? (line) => appendFileSync(env.GATEWAY_AUDIT_FILE, line + '\n') : (line) => console.log(line);
  const providers = env.GATEWAY_SIMULATE === '1' ? createSimProviders({ seed: 1, clock: realClock }).providers : providersFromEnv(env);
  if (!Object.keys(providers).length) throw new Error('No providers configured. Set PROVIDER_A_URL (and B/C), or GATEWAY_SIMULATE=1.');
  return new Gateway({ providers, models, teams: TEAMS, auditSink });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const gateway = gatewayFromEnv();
  const teamKeys = parseTeamKeys(process.env.TEAM_KEYS);
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  createServer({ gateway, teamKeys }).listen(port, host, () => {
    console.error(`llm-gateway listening on http://${host}:${port} (${teamKeys ? 'team keys required' : 'x-team header trusted: local development only'})`);
  });
}
