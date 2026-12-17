# Decisions

## What I built

This is a non-streaming, OpenAI-compatible chat gateway built with FastAPI. It issues virtual API keys, atomically caps accepted requests per key, and forwards calls using a server-side provider credential. It stores request outcomes, token counts, and estimated USD spend in SQLite locally or PostgreSQL on Render. A small admin API creates keys and reports per-key usage.

## Request lifecycle

```text
Client -> POST /v1/chat/completions -> validate key and model
       -> atomic budget increment + pending usage row
       -> provider call (one retry on returned 429/5xx)
       -> finalize usage row -> provider response or clear gateway error
```

The virtual key is hashed before lookup. The database transaction increments `used_requests` only when it is below `request_limit`, and inserts the pending event in the same transaction. The provider call happens outside the transaction so a slow network call does not hold a database lock. After the provider responds, the event is finalized with status, reported tokens, estimated cost, and attempt count.

## Key decisions

1. **Non-streaming calls.** Streaming would improve time to first token, but makes accurate usage and failure handling harder once bytes have reached the client. I chose non-streaming to keep the complete response and usage in one place before returning it. The tradeoff is higher perceived latency.
2. **Request-count caps.** Token or currency caps align more closely with spending, but exact usage is unknown before a provider call. I chose an atomic request cap, which reliably blocks excess traffic without guessing tokens. One large request can cost much more than another, so the cap is a coarse financial guardrail; `max_completion_tokens` is limited to 2048 and only one configured model is allowed.
3. **Synchronous usage writes.** Async logging would reduce response latency, but a crash could lose records. I insert a pending row before forwarding and finalize it before returning. This adds two database transactions per request; a crash between them leaves a `pending` row that needs reconciliation.
4. **One provider, short retry policy.** A second provider would increase availability but complicate credentials, pricing, and response mapping. I retry once after a returned 429 or 5xx response and fail clearly after that. I do not retry a timeout because the upstream may have processed it and a second call could duplicate cost.
5. **SQLite locally, PostgreSQL for deployment.** SQLite makes local setup simple; PostgreSQL preserves data across Render web instances and restarts. SQLAlchemy lets the same conditional update enforce the cap in both. This adds a database dependency to deployment.

## Why the gateway enforces budgets

Callers cannot be trusted to count and stop their own traffic: they may be buggy, compromised, or unaware of other callers sharing the key. The gateway is the last common point before provider spend. It must reserve budget before forwarding, in the same database used by all service instances, or concurrent requests can exceed the cap.

## Concurrency

The cap uses `UPDATE virtual_keys SET used_requests = used_requests + 1 WHERE id = ? AND used_requests < request_limit`. The database executes that update atomically. When two calls hit a key with one request left, one update succeeds and the other receives 429. A concurrency test sends eight requests to a one-request key and asserts exactly one is forwarded.

## What I left out

I did not build a frontend, streaming, multiple providers, caching, or a complex multi-tenant control plane. None is needed for the minimum request lifecycle. I also did not claim exact billing: cost is an estimate from provider-reported tokens and configured per-million-token rates. The rates should be updated when provider pricing changes.

## Least confident decision

Counting failed accepted requests toward the cap avoids repeated free retries and makes the cap predictable. On the other hand, a key can run out during an upstream outage without receiving useful responses. A later version could offer separate attempt and successful-request caps, but that would make budget policy harder to explain.

## Where it breaks and one more week

A process crash can leave a pending usage row. Provider-reported usage can be absent or malformed, and a timeout may still incur an upstream charge that the gateway cannot measure. The admin token is global and key rotation/revocation endpoints are absent. With one more week, I would add pending-row reconciliation, explicit key revocation and rotation, migrations, metrics and alerts, and a staging deployment exercised against a real provider.
