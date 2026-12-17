# Decisions

## What was built

This is a non-streaming chat gateway for Groq and Gemini, with Groq primary and Gemini fallback in the supplied configuration. Admins issue hashed virtual API keys with USD or INR budgets; callers use those keys to request completions. The gateway records successful provider token usage and reference-rate spend equivalents in PostgreSQL and exposes admin history and summaries. It retries transient errors and can fall back to the configured second provider.

## Request lifecycle

Client sends gateway key and validated messages → gateway hashes key → PostgreSQL locks its key row → gateway checks enabled state and conservative budget estimate → selected provider is called, with bounded retry and optional fallback → actual usage is costed and both spend and usage are written in the same transaction → lock is released → provider response goes to client. A failed database write rolls back and returns an error rather than reporting success without accounting.

## Important decisions

1. **Non-streaming:** Streaming would improve latency, but final usage and reliable budget accounting arrive at the end. Non-streaming keeps the response and transaction atomic. The trade-off is higher perceived latency and no partial output.
2. **Estimated spend budgets:** Request or token caps are easier to enforce, but spend-equivalent quotas are directly useful to operators. Configured provider rates and a fixed INR conversion make calculations explainable, but estimates can differ from invoices and must be maintained. Groq free-tier usage can cost zero; its nonzero reference rate is an accounting quota, not money billed.
3. **One key-row lock through the call:** A reservation system could free database connections during network calls, but crash recovery and release logic are more complex. Holding `SELECT FOR UPDATE` through the call serializes concurrent requests for a key across instances and keeps spend and logging atomic. It limits throughput per key and consumes a connection during timeouts.
4. **Native HTTP adapters:** SDKs offer conveniences, but direct calls keep the provider payloads easy to understand. The trade-off is manual schema validation and updating adapters if provider APIs change.
5. **Retry transient errors, then fallback:** A single retry handles brief network or 429/5xx faults. Authentication, access, and model-availability failures (401/403/404) trigger fallback without retrying the same provider. A 400 request error fails without fallback because the payload may be invalid for both providers. A timed-out attempt might still have consumed provider tokens; this is a known billing uncertainty.

## Why enforce at the gateway?

Callers cannot see all spending by a virtual key, and a caller could omit its own checks. The gateway is the one shared point before provider credentials are used. It can reject a request using the key's committed spend and record the result under the same lock.

## Concurrency and precision

Two requests on a nearly exhausted key queue on the same PostgreSQL row. The second rechecks after the first commits and receives 402 if its preflight estimate no longer fits. Decimal arithmetic and `numeric(18,8)` avoid floating-point money errors. The preflight estimate uses a generous bound from UTF-8 request bytes and maximum output tokens at the highest eligible provider rate. Actual provider metering could theoretically exceed that bound, and prices can change; an overrun is still logged accurately, then future requests are blocked.

## Deliberate cuts and least-confident choice

No frontend, streaming, semantic caching, local model, tenant roles, or complex routing. They do not improve the core within the assignment's time scope. The least confident choice is holding a transaction across the provider call: it is the clearest way to guarantee same-key serialization but could exhaust the pool under heavy traffic. A durable reservation ledger with expiry and reconciliation is the next design for scale. Without a Gemini key, remove `SECONDARY_PROVIDER` to run Groq-only; transient errors then receive one retry before a clear failure.

## Where it breaks and another week

Timeouts can create unobserved provider charges, provider price changes can make estimates stale, and large traffic can exhaust the 10-connection pool. In another week I would add a reservation ledger and reconciliation, account for provider-specific cached/reasoning token pricing, add monitoring, and run load tests against Neon. A real deployment and live provider check still require owner credentials and a Render account.
