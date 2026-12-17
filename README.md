# Minimal LLM Gateway

A small HTTP service that accepts gateway-issued keys, enforces a per-key request cap, forwards non-streaming chat requests to an OpenAI-compatible provider, and records usage and estimated spend. The provider credential stays on the server.

## Run locally

Requires Python 3.12+ and an API key for an OpenAI-compatible chat-completions provider.

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
Copy-Item .env.example .env
```

Edit `.env` with a random `ADMIN_TOKEN` (at least 32 characters) and your `PROVIDER_API_KEY`. Check the provider model and the configured input/output price rates. These are estimates in USD per million tokens; prices can change. Then start:

```powershell
uvicorn gateway.app:app --reload
```

Create a virtual key. The response shows the raw key once; save it securely. The database stores only its SHA-256 hash.

```powershell
curl.exe -X POST http://127.0.0.1:8000/admin/keys `
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN" `
  -H "Content-Type: application/json" `
  -d '{"name":"demo","request_limit":10}'
```

Call the model:

```powershell
curl.exe -X POST http://127.0.0.1:8000/v1/chat/completions `
  -H "Authorization: Bearer YOUR_VIRTUAL_KEY" `
  -H "Content-Type: application/json" `
  -d '{"model":"gpt-5.4-mini","messages":[{"role":"user","content":"Say hello"}]}'
```

Read usage with the key ID returned by the creation request:

```powershell
curl.exe http://127.0.0.1:8000/admin/keys/YOUR_KEY_ID/usage `
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN"
```

`GET /health` checks that the process can reach its database. Interactive API documentation is at `/docs`.

## API behavior

- `POST /v1/chat/completions` accepts `model`, string-content `messages`, `max_completion_tokens`, and `stream: false`. The configured model is the only permitted model. The endpoint returns the provider's JSON completion response.
- Each accepted request consumes one unit of its key's request budget, including failed provider attempts. An exhausted key receives HTTP 429 before any provider call.
- Each accepted request creates a usage record. Successful records include provider-reported input/output tokens and an estimated cost. Failed calls record zero reported tokens and zero estimated cost; a timeout can still incur provider-side charges.
- A transient 429 or 5xx provider response is retried once. A timeout is not retried because the provider may already have processed the request. Persistent provider failures return 502, and timeouts return 504.
- The raw virtual key is never logged or returned again. Admin endpoints require a separate bearer token.

## Test

```powershell
python -m pytest -q
```

The tests use a mocked provider and cover forwarding, authentication, budget blocking, usage, retry behavior, timeout behavior, and concurrent requests at the cap.

## Deploy

`render.yaml` defines a Render Docker web service and a PostgreSQL database. Render's [Blueprint format](https://render.com/docs/blueprint-spec) supports linking the database URL and prompting for secret values. The free plans in this file are suitable for a demonstration; review current [plan limits](https://render.com/pricing) and database retention before relying on them.

1. Push this repository to GitHub.
2. In Render, create a Blueprint from the repository and enter `PROVIDER_API_KEY` when prompted. The Blueprint generates an `ADMIN_TOKEN`; retrieve it from the Render service's environment settings.
3. Wait for deployment, then visit `https://YOUR-SERVICE.onrender.com/health`.
4. Replace the local base URL in the examples above with the service URL and create a virtual key.

Secrets are configured in Render, not committed. The production database uses PostgreSQL, so usage survives web service restarts. No real URL is included here until a deployment has actually succeeded.
