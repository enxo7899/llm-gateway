/** Provider adapters for any chat-completions HTTP API. URLs and keys come from environment variables only. */
import { ProviderError } from '../src/errors.js';

/** Parse a Retry-After header (seconds or an HTTP date) into milliseconds. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === '') return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * @param {{url: string, apiKey?: string}} cfg full chat-completions endpoint URL
 * @returns {import('../src/gateway.js').Provider}
 */
export function createHttpProvider({ url, apiKey }) {
  return {
    async call(req, { timeoutMs }) {
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(apiKey && { authorization: `Bearer ${apiKey}` }) },
          body: JSON.stringify({ model: req.model, messages: req.messages, max_tokens: req.max_tokens }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        throw new ProviderError(timedOut ? 'upstream timed out' : `network error: ${err?.cause?.code ?? err?.message}`, { kind: timedOut ? 'timeout' : 'network' });
      }
      if (!res.ok) {
        throw new ProviderError(`upstream returned ${res.status}`, { status: res.status, retryAfterMs: parseRetryAfter(res.headers.get('retry-after')) });
      }
      const json = await res.json().catch(() => null);
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new ProviderError('upstream returned an unexpected body', { status: 502 });
      return { content, usage: json.usage && { prompt_tokens: json.usage.prompt_tokens, completion_tokens: json.usage.completion_tokens } };
    },
  };
}

/**
 * Providers are enabled by setting PROVIDER_A_URL, PROVIDER_B_URL, PROVIDER_C_URL (and optionally *_API_KEY).
 * @param {Record<string, string|undefined>} env
 */
export function providersFromEnv(env) {
  const out = {};
  for (const letter of ['A', 'B', 'C']) {
    const url = env[`PROVIDER_${letter}_URL`];
    if (url) out[`provider-${letter.toLowerCase()}`] = createHttpProvider({ url, apiKey: env[`PROVIDER_${letter}_API_KEY`] });
  }
  return out;
}
