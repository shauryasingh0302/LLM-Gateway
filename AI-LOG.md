# AI build log

This log describes the work in this repository's creation session. The person submitting it should review the code and update this account to reflect any later work.

## Tools and work

Codex, running GPT-6, read the take-home PDF, generated the FastAPI service, SQLAlchemy models, tests, Dockerfile, Render Blueprint, and documentation. It used provider and Render documentation to check chat usage fields, retry guidance, and Blueprint database/secret wiring. Tests were run with a mocked provider rather than a real provider credential.

## An AI mistake I caught

The first generated provider loop retried timeouts. That is misleading resilience for a non-idempotent LLM call: a read timeout does not prove the provider stopped processing, so a retry can produce two billable completions. Review of the call path caught this; the timeout branch now returns 504 without retrying, and a test verifies one upstream attempt.

## A suggestion I overrode

The assignment allowed cost-based budgets. I chose a request-count cap instead of a cost cap because actual token cost is known only after the call, while a request can be reserved atomically before forwarding. The service still reports estimated cost, but does not present that estimate as a hard spending guarantee.

## Keeping control of generated code

I checked the authentication path to ensure provider credentials are read only from server configuration and virtual keys are stored as hashes. I reviewed the conditional SQL update that enforces the cap, then ran a concurrent test with one remaining request. I inspected the exact provider payload, retry statuses, timeout behavior, and usage calculation; the tests use a fake provider so they cannot accidentally spend money.

## What I learned

The provider's chat-completions usage fields (`prompt_tokens` and `completion_tokens`) and Render Blueprint's database and secret references were verified from current documentation while building the project. I used those references to keep the spend calculation and deployment configuration explicit rather than relying on memory.
