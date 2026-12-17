# RentOk LLM Gateway

A small HTTP gateway for non-streaming chat completions. It issues virtual keys, enforces per-key estimated spend caps, routes to Groq or Gemini, and stores successful usage in PostgreSQL. It has no frontend. The supplied configuration uses Groq as primary and Gemini as fallback.

## Architecture

```mermaid
flowchart LR
  Client --> Express
  Admin --> Express
  Express --> PostgreSQL
  Express --> GatewayService
  GatewayService -->|row lock and budget check| PostgreSQL
  GatewayService --> Gemini
  GatewayService --> Groq
  Gemini --> GatewayService
  Groq --> GatewayService
  GatewayService -->|spend and usage, same transaction| PostgreSQL
  GatewayService --> Express
```

Stack: Node.js, TypeScript, Express, PostgreSQL/Neon, Drizzle ORM/Kit, Zod, Jest, Supertest, npm. Provider calls use native `fetch`.

## Local setup

1. Install Node.js 22 or newer and PostgreSQL, or create a Neon database.
2. Run `npm ci` and copy `.env.example` to `.env`.
3. Set `DATABASE_URL`, a random `ADMIN_SECRET` of at least 32 characters, `GROQ_API_KEY`, and `GEMINI_API_KEY`. The example selects Groq primary and Gemini fallback. Set the model and accounting rates. Do not commit `.env`.
4. Run `npm run db:migrate` then `npm run dev`.
5. `npm run build`, `npm test`, and `npm start` are the production build, unit tests, and production start commands.

Run `npm run test:integration` against a dedicated PostgreSQL test database after applying migrations. It uses `DATABASE_URL` from `.env`, makes real concurrent HTTP requests and PostgreSQL transactions, and mocks only the external LLM providers. The suite inserts temporary API keys and usage rows, verifies same-key locking and independent-key progress, and deletes its records in `finally` blocks. Use a database where creating and deleting test records is acceptable.

`npm run db:generate` regenerates SQL after schema changes. Generated SQL in `drizzle/` is committed; `db:migrate` applies it. Neon connection strings should use TLS. The health endpoint checks database connectivity.

## Configuration

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string |
| `ADMIN_SECRET` | Separate admin credential, at least 32 characters |
| `GROQ_API_KEY` | Server-side Groq credential, needed by default |
| `GEMINI_API_KEY` | Server-side Gemini credential for the configured fallback |
| `PRIMARY_PROVIDER`, `SECONDARY_PROVIDER` | `groq` or `gemini`; example uses Groq then Gemini |
| `GROQ_MODEL`, `GEMINI_MODEL` | Provider model identifiers |
| `*_INPUT_USD_PER_MILLION`, `*_OUTPUT_USD_PER_MILLION` | USD reference rates per million tokens; set Groq rates, update other rates if used |
| `INR_PER_USD` | Fixed USD to INR accounting conversion |
| `PROVIDER_TIMEOUT_MS` | Timeout per provider attempt, default 12000 |
| `PORT`, `LOG_LEVEL` | Server port and structured log level |

Groq's free tier may charge nothing, so `estimated_cost` is a reference-rate equivalent used to enforce budgets, **not an actual bill or cash spent**. The example uses `qwen/qwen3.8-27b`, which Groq currently lists under its [free-plan limits](https://console.groq.com/docs/rate-limits); it is a preview model that may change. The example rates come from its [model page](https://console.groq.com/docs/model/qwen/qwen3.8-27b). Verify rates and your account's limits before production use. A key's budget currency is fixed when created. Updating a budget below spent blocks further calls until increased.

## API

All `/api` routes require the exact header `x-admin-secret: YOUR_ADMIN_SECRET`. The chat route requires `Authorization: Bearer YOUR_GATEWAY_KEY`. Use `curl.exe` in PowerShell (or `curl` in bash). The examples below assume the server is running at `http://localhost:3000`.

| Method | Path | Required headers | Body/query |
| --- | --- | --- | --- |
| GET | `/health` | None | None |
| POST | `/api/keys` | `x-admin-secret`, `content-type: application/json` | `name`, decimal-string `budget`, `currency` (`USD` or `INR`) |
| GET | `/api/keys` | `x-admin-secret` | None |
| PATCH | `/api/keys/:id` | `x-admin-secret`, `content-type: application/json` | One or both of `enabled` (boolean), `budget` (decimal string) |
| DELETE | `/api/keys/:id` | `x-admin-secret` | None; disables the key |
| POST | `/v1/chat/completions` | `Authorization`, `content-type: application/json` | `messages`, optional `max_output_tokens`, optional `provider` (`groq` or `gemini`) |
| GET | `/api/usage?limit=50&offset=0` | `x-admin-secret` | Optional pagination query |
| GET | `/api/usage/:keyId?limit=50&offset=0` | `x-admin-secret` | Optional pagination query |
| GET | `/api/usage/:keyId/summary` | `x-admin-secret` | None |

Admin key creation returns the raw gateway key exactly once. Key listings, updates, usage responses, and logs never include the raw key or SHA-256 hash. Chat responses include `id`, `provider`, `model`, an assistant `message`, and `usage` with input/output/total tokens, estimated cost, and currency.

### 1. Health check

```bash
curl.exe -i http://localhost:3000/health
```

Expected response: `200` and `{ "status": "ok" }`.

### 2. Create an API key

```bash
curl.exe -i -X POST http://localhost:3000/api/keys `
  -H "x-admin-secret: YOUR_ADMIN_SECRET" `
  -H "content-type: application/json" `
  --data-raw '{"name":"demo","budget":"1.00","currency":"USD"}'
```

Save the returned `id` as `KEY_ID` and the returned `apiKey` as `GATEWAY_KEY`. The response has the form `{ "id": "...", "name": "demo", "budget": "1.00000000", "spent": "0.00000000", "currency": "USD", "enabled": true, "apiKey": "gw_..." }`.

For bash, replace PowerShell backticks with `\` line continuations. Never put the returned key in source control.

### 3. List keys

```bash
curl.exe -i http://localhost:3000/api/keys \
  -H "x-admin-secret: YOUR_ADMIN_SECRET"
```

Expected response: `200` with an array of keys. The `apiKey` and `keyHash` fields are intentionally absent.

### 4. Send a chat completion

```bash
curl.exe -i -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer GATEWAY_KEY" \
  -H "content-type: application/json" \
  --data-raw '{"messages":[{"role":"user","content":"Say hello in one sentence."}],"max_output_tokens":64}'
```

To force a configured provider instead of primary-then-fallback routing, include `"provider":"groq"` or `"provider":"gemini"`. `messages` must contain 1–20 objects with `role` (`system`, `user`, or `assistant`) and nonempty `content`. `max_output_tokens` must be an integer from 1 to 2048.

Expected response: `200` with `provider`, `model`, `message`, and `usage`. Invalid/missing gateway keys return `401`; an exhausted budget returns `402`; provider failure after fallback returns `502`.

### 5. Update or disable a key

```bash
curl.exe -i -X PATCH http://localhost:3000/api/keys/KEY_ID \
  -H "x-admin-secret: YOUR_ADMIN_SECRET" \
  -H "content-type: application/json" \
  --data-raw '{"enabled":false}'

curl.exe -i -X PATCH http://localhost:3000/api/keys/KEY_ID \
  -H "x-admin-secret: YOUR_ADMIN_SECRET" \
  -H "content-type: application/json" \
  --data-raw '{"budget":"2.50"}'

curl.exe -i -X DELETE http://localhost:3000/api/keys/KEY_ID \
  -H "x-admin-secret: YOUR_ADMIN_SECRET"
```

`PATCH` returns `200` with the sanitized key record. `DELETE` returns `204` and disables the key while retaining usage history.

### 6. Inspect usage and spend

```bash
curl.exe -i "http://localhost:3000/api/usage?limit=50&offset=0" \
  -H "x-admin-secret: YOUR_ADMIN_SECRET"

curl.exe -i "http://localhost:3000/api/usage/KEY_ID?limit=50&offset=0" \
  -H "x-admin-secret: YOUR_ADMIN_SECRET"

curl.exe -i http://localhost:3000/api/usage/KEY_ID/summary \
  -H "x-admin-secret: YOUR_ADMIN_SECRET"
```

The summary includes the sanitized key, `remaining`, and `byProviderModel` rows containing request count, input tokens, output tokens, and estimated cost. Invalid UUIDs return `400`; a valid but missing key returns `404`.

### Authentication and validation checks

```bash
# Missing or incorrect admin secret: 401
curl.exe -i http://localhost:3000/api/keys
curl.exe -i http://localhost:3000/api/keys -H "x-admin-secret: wrong-secret"

# Invalid gateway key: 401
curl.exe -i -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer gw_invalid" \
  -H "content-type: application/json" \
  --data-raw '{"messages":[{"role":"user","content":"test"}]}'
```

Errors use `{ "error": { "code": "...", "message": "..." } }`. Invalid payloads return `400`, malformed JSON returns `400`, bodies over 64 KiB return `413`, missing/disabled keys return `401`, insufficient budget returns `402`, missing records return `404`, and provider failures return `502`.

## Render deployment

1. Create a Neon PostgreSQL database and copy its TLS connection string privately.
2. Push this source to a Git repository accessible to Render.
3. Create a Render Blueprint from `render.yaml` or a Node web service with build `npm ci && npm run build`, start `npm run start`, health path `/health`.
4. Set `DATABASE_URL`, `ADMIN_SECRET`, `GROQ_API_KEY`, `GEMINI_API_KEY`, Groq and Gemini rates, and `INR_PER_USD` in Render's environment panel. Render supplies `PORT` automatically.
5. Run `npm run db:migrate` with the same `DATABASE_URL` from a trusted local machine or a Render one-off shell before sending traffic. Apply future migrations before deploying schema-dependent code.
6. Verify `/health`, create a key, send a real provider request, and inspect `/api/usage/:keyId/summary`. Check 402 on an exhausted key and 401 for admin routes without the secret.

No URL is included because deployment requires the owner's Neon, Groq, Git, and Render credentials.

## Operational limits

Budget accounting uses configured token rates and a fixed exchange rate, so it is an estimate, not a provider invoice. A PostgreSQL row lock remains held through the provider call, serializing traffic per key and consuming a database connection. Provider retries or fallback after a timeout can incur unobserved charges if the first provider processed the request but did not return a response. Successful provider responses are returned only after spend and usage commit; a database failure returns 500 instead. No caching, streaming, or multi-tenant admin roles are included.
