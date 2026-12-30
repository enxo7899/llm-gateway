# LLM gateway: cost control and reliability for company LLM features

[![tests](https://github.com/enxo7899/llm-gateway/actions/workflows/pages.yml/badge.svg)](https://github.com/enxo7899/llm-gateway/actions/workflows/pages.yml) [![live demo](https://img.shields.io/badge/live_demo-open-c4401a)](https://enxo7899.github.io/llm-gateway/) [![licence: MIT](https://img.shields.io/badge/licence-MIT-555)](LICENSE)

When several teams call chat models directly, one provider outage becomes your outage, one chatty script empties the budget, and customer data leaves the building in prompts. This gateway sits in front of the providers and fixes all three, with no runtime dependencies.

**▶ Live demo: https://enxo7899.github.io/llm-gateway/** (press "Send a card number and a phone", then "Replay a day")

![Operator console with the decision trace and dashboard](docs/overview.png)

The demo context is Vela Freight, a fictional logistics company whose support, sales and ops teams use the gateway. Providers in the demo are offline stand-ins and all prices are fictional.

## What it does

| Capability | Detail |
|---|---|
| Routing | Cheapest model that meets the request's quality tier, per-team policy (minimum tier, allowed providers), the rest of the models as a fallback chain |
| Reliability | Retries with exponential backoff and full jitter, honours `retry-after`, one overall deadline per request, circuit breaker per provider (closed, open, half-open with one probe) |
| Budgets | Daily EUR cap and requests-per-minute bucket per team. Worst-case cost is reserved before the call, so concurrent requests cannot overspend. Over the cap means a clear 402, no provider call |
| Cache | Exact match plus near-duplicate match (normalised text, character 3-gram similarity, numbers must match). TTL, and never shared across teams or quality tiers |
| Privacy | Emails, phone numbers (+355, +39 and others), IBANs (checksum) and card numbers (Luhn) are replaced before the prompt leaves. Emails and phones are put back in the reply; cards and IBANs never are |
| Audit | One JSON line per request: team, route, attempts, latency, tokens, cost, cache, redaction counts. No prompt text |
| Server | `POST /v1/chat/completions` in chat-completions shape, any chat-completions HTTP API as upstream, keys from env vars |

## Measured: one seeded day, three ways

1,500 fictional requests (seed 2026) with 178 exact repeats, 101 near-repeats, 103 prompts holding personal data, and one bad spell per provider. Simulated providers, invented latencies, error rates and prices. Reproduce with `npm run benchmark`; the page and this table read `docs/results.json`.

| | Direct to provider-c | Direct to provider-a | Through the gateway |
|---|---|---|---|
| Total cost | €3.42 | €0.58 | **€1.22** |
| Latency p50 / p95 | 1,510 / 3,127 ms | 906 / 1,841 ms | **811** / 2,143 ms |
| Errors seen by the apps | 2.13% | 20.27% | **0.07%** |
| Cache hit rate | 0% | 0% | **13.4%** |
| Personal data items sent to providers | 166 | 166 | **0** |
| Answered below the requested quality | 0 | 130 | **0** |

With deliberately tight budgets the gateway hard-blocked 280 requests and every team stayed within its cap. The cheapest direct option costs less because it is the weakest model: it fails 1 request in 5 and answers 130 careful-tier requests with a model below the requested quality. The gateway's p95 is higher than provider-a's because retries and fallbacks add time to the unlucky requests.

## How it works

```
 app --> rate limit --> redact PII --> cache --> route --> [ breaker? -> reserve budget -> call ] --> restore --> audit
                                         |          |                      | retries, backoff, deadline
                                       hit: done   cheapest model meeting the tier, then fallbacks
```

`src/` is pure: time, randomness and providers are injected. The same modules run in Node, in the browser demo and in the tests. See [docs/DESIGN.md](docs/DESIGN.md) for the trade-offs and what production would need.

<p>
<img src="docs/card-redaction.png" width="49%" alt="Card number and phone redacted before the provider sees the prompt" />
<img src="docs/outage-breaker.png" width="49%" alt="Circuit open: the failing provider is skipped and nothing is sent to it" />
</p>
<p>
<img src="docs/budget-block.png" width="49%" alt="A team over its budget is hard-blocked with a clear message" />
<img src="docs/mobile.png" width="24%" alt="Console on a phone" />
</p>

## Run it

Needs Node 22 or newer. No install step.

```bash
npm test               # 65 tests
npm run benchmark      # rewrites docs/results.json
npm run dev            # demo page at http://127.0.0.1:5184/
npm run simulate       # gateway on http://127.0.0.1:8787 with offline stand-in providers
```

Try the simulated server:

```bash
curl -s -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H 'x-team: support' -H 'x-quality-tier: 1' -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Call me on +355 69 555 0142 about parcel VF-1"}]}'
```

Use real providers: set the endpoint of any chat-completions HTTP API for each provider you want, then start the server.

```bash
export PROVIDER_A_URL=https://api.example-a.test/v1/chat/completions PROVIDER_A_API_KEY=...
export PROVIDER_B_URL=... PROVIDER_B_API_KEY=...
export TEAM_KEYS="support:key-one,sales:key-two,ops:key-three"   # teams authenticate with Authorization: Bearer
export GATEWAY_AUDIT_FILE=audit.jsonl
npm start
```

Without `TEAM_KEYS` the `x-team` header is trusted, which is for local development only. Other endpoints: `GET /healthz`, `GET /v1/gateway/status` (circuits and budgets), `GET /v1/gateway/summary` (audit totals). `npm run screenshots` regenerates the images in `docs/` (needs `npm run dev` running and Playwright).

## Adapt it to your business

- `src/config.js`: your teams, daily caps, request limits, models, prices and tier for each model. Replace the fictional prices with your contract rates, or point `GATEWAY_MODELS_FILE` at a JSON file with the same fields (`upstream` sets the model name sent to the provider).
- `server/upstream.js`: add a provider by adding its URL variable.
- `data/traffic.json`: replace the prompts with your own to replay your real kinds of traffic.

## Limits

- Budgets and the audit log live in memory. A restart forgets today's spend; production needs a shared store.
- Token counts for the budget reserve are characters divided by four. A provider that ignores `max_tokens` can overshoot; the overshoot is recorded and blocks later requests, but it is not prevented.
- Failed and timed-out attempts are treated as free. Some providers bill them.
- Near-duplicate matching can miss paraphrases and, with a low threshold, could serve a close but wrong answer. The default threshold is 0.9 with a numbers-must-match guard, and it has not been tuned on real traffic.
- Redaction is pattern based. It also catches the usual ways of writing around a filter (lowercase or hyphenated IBANs, cards with dots, `00` country prefixes, `(069)` area codes, `name [at] domain [dot] com`), but it does not find names or addresses, unusual phone formats can still slip through, and `name at domain.com` with a bare "at" is left alone so ordinary sentences are not redacted.
- Quality tiers are labels you assign to models. The gateway does not measure answer quality.
- All benchmark numbers come from simulated providers with invented parameters. They show the mechanism, not what your providers will do.
- No streaming.

---
Built by **[EmSoft](https://github.com/enxo7899)**: AI integration for businesses, with cost control and reliability for LLM features. Get in touch through my Fiverr or Upwork profile.
