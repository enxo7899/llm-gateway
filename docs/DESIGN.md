# Design notes

## Shape of the system

```
 app (support / sales / ops)
        | POST /v1/chat/completions   (x-team, x-quality-tier)
        v
 +--------------------------- Gateway.handle() ----------------------------+
 | 1 rate limit   token bucket per team (requests per minute)              |
 | 2 redact       emails, phones, IBANs (mod 97), cards (Luhn) -> [CARD_1] |
 | 3 cache        exact, then near-duplicate; scoped to team + tier + TTL  |
 | 4 route        cheapest model meeting the tier, rest = fallback chain   |
 | 5 per attempt  circuit breaker? -> reserve budget -> call -> settle     |
 |                retries: backoff + jitter, retry-after, overall deadline |
 | 6 restore      emails/phones back into the reply (never cards, IBANs)   |
 | 7 audit        one JSON line: counts and numbers, never prompt text     |
 +-------------------------------------------------------------------------+
        |                |                 |
   provider-a       provider-b        provider-c      (any chat-completions HTTP API)
```

`src/` has no I/O. Time comes from an injected clock, providers are injected objects with one method, randomness is injected. The browser demo, the benchmark, the tests and the HTTP server all build the same `Gateway`; only the clock and the providers differ.

## Decisions and trade-offs

- **Reserve, then settle.** A team's daily cap is enforced by holding the worst-case cost (prompt estimate plus `max_tokens` at that model's output price) before the call and replacing it with the real cost after. The check and the hold are synchronous, so concurrent requests cannot overspend. The price is that a team near its cap is blocked slightly early.
- **Money in integer micro-EUR.** Sums never drift. EUR per million tokens is numerically micro-EUR per token, so the price table needs no conversion.
- **Failures are not billed.** A failed or timed-out attempt releases its reservation. Real providers sometimes bill timeouts; see Limits.
- **429 does not trip the breaker.** It means "slow down", not "broken". Only 5xx, timeouts and network errors count. A half-open circuit lets exactly one probe through.
- **Cache is exact plus n-gram, not embeddings.** Character 3-gram Jaccard on normalised text, with a guard that the numbers in both prompts are identical, so "invoice 1234" never matches "invoice 1235". It is cheap and explainable, and it misses paraphrases.
- **Redaction happens before the cache.** Cache keys and stored answers contain placeholders, never PII. On a hit the current request's own values are put back.
- **Virtual time for simulation.** The simulator sleeps by moving a clock, so a day of 1,500 requests runs in milliseconds and every number is reproducible from the seed.
- **Handle never throws for expected failures.** It returns `{ok, status, body, entry, trace}`, so the server, the page and the tests read the same shape.

## What I would do next for production

- Persist budgets and the audit log (they live in memory now) and share breaker state between gateway instances.
- Stream responses; the current path is request/response only.
- Count tokens with the provider's tokenizer instead of characters divided by four.
- Per-team API keys with rotation, instead of the simple `TEAM_KEYS` list.
- Hedged requests for the slowest percentile, and active health probes instead of learning from live traffic.
- Make the near-duplicate threshold a per-team setting and measure wrong-hit rate on real traffic.
