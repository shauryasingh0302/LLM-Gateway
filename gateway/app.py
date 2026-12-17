import hashlib
import hmac
import secrets
import uuid
from decimal import Decimal, ROUND_HALF_UP
from typing import Literal

import httpx
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select, text, update

from gateway.config import Settings
from gateway.db import UsageEvent, VirtualKey, make_session_factory


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Message(StrictModel):
    role: Literal["system", "developer", "user", "assistant"]
    content: str = Field(min_length=1)


class ChatRequest(StrictModel):
    model: str
    messages: list[Message] = Field(min_length=1)
    max_completion_tokens: int = Field(default=512, ge=1, le=2048)
    stream: Literal[False] = False


class NewKey(StrictModel):
    name: str = Field(min_length=1, max_length=100)
    request_limit: int = Field(ge=1, le=1_000_000)


def key_digest(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def authenticate_admin(settings: Settings, header: str | None):
    if not header or not header.startswith("Bearer ") or not hmac.compare_digest(header[7:], settings.admin_token):
        raise HTTPException(401, "Invalid admin token")


def authenticate_key(session, header: str | None) -> VirtualKey:
    if not header or not header.startswith("Bearer "):
        raise HTTPException(401, "Missing virtual key")
    candidate = header[7:]
    if not candidate.startswith("vgw_") or len(candidate) > 256:
        raise HTTPException(401, "Invalid virtual key")
    key = session.scalar(select(VirtualKey).where(VirtualKey.key_hash == key_digest(candidate)))
    if key is None or not key.active:
        raise HTTPException(401, "Invalid virtual key")
    return key


def cost_microusd(settings: Settings, input_tokens: int, output_tokens: int) -> int:
    amount = Decimal(input_tokens) * settings.input_usd_per_million + Decimal(output_tokens) * settings.output_usd_per_million
    return int(amount.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def create_app(settings: Settings | None = None, transport: httpx.BaseTransport | None = None) -> FastAPI:
    settings = settings or Settings()
    sessions = make_session_factory(settings.database_url)
    app = FastAPI(title="Minimal LLM Gateway", version="1.0.0")
    app.state.sessions = sessions
    app.state.provider_client = httpx.Client(transport=transport, timeout=settings.provider_timeout_seconds)

    @app.get("/health")
    def health():
        with sessions() as session:
            session.execute(text("SELECT 1"))
        return {"status": "ok"}

    @app.post("/admin/keys", status_code=201)
    def create_key(body: NewKey, authorization: str | None = Header(default=None)):
        authenticate_admin(settings, authorization)
        raw_key = "vgw_" + secrets.token_urlsafe(32)
        record = VirtualKey(id=str(uuid.uuid4()), name=body.name, key_hash=key_digest(raw_key), request_limit=body.request_limit)
        with sessions.begin() as session:
            session.add(record)
        return {"id": record.id, "name": record.name, "key": raw_key, "request_limit": record.request_limit}

    @app.get("/admin/keys/{key_id}/usage")
    def get_usage(key_id: str, authorization: str | None = Header(default=None)):
        authenticate_admin(settings, authorization)
        with sessions() as session:
            key = session.get(VirtualKey, key_id)
            if key is None:
                raise HTTPException(404, "Key not found")
            summary = session.execute(select(func.count(UsageEvent.id), func.coalesce(func.sum(UsageEvent.input_tokens), 0), func.coalesce(func.sum(UsageEvent.output_tokens), 0), func.coalesce(func.sum(UsageEvent.estimated_cost_microusd), 0)).where(UsageEvent.key_id == key_id)).one()
            recent = session.scalars(select(UsageEvent).where(UsageEvent.key_id == key_id).order_by(UsageEvent.created_at.desc()).limit(100)).all()
            return {
                "key_id": key.id, "name": key.name, "request_limit": key.request_limit, "used_requests": key.used_requests,
                "total_logged_requests": summary[0], "input_tokens": summary[1], "output_tokens": summary[2],
                "estimated_cost_usd": str(Decimal(summary[3]) / Decimal(1_000_000)),
                "recent_requests": [{"id": row.id, "model": row.model, "status": row.status, "input_tokens": row.input_tokens, "output_tokens": row.output_tokens, "estimated_cost_usd": str(Decimal(row.estimated_cost_microusd) / Decimal(1_000_000)), "provider_attempts": row.provider_attempts, "timestamp": row.created_at.isoformat()} for row in recent],
            }

    @app.post("/v1/chat/completions")
    def chat(body: ChatRequest, authorization: str | None = Header(default=None)):
        if body.model != settings.model:
            raise HTTPException(400, f"Only model '{settings.model}' is supported")
        with sessions.begin() as session:
            key = authenticate_key(session, authorization)
            # Conditional UPDATE is atomic in both SQLite and PostgreSQL.
            result = session.execute(update(VirtualKey).where(VirtualKey.id == key.id, VirtualKey.active.is_(True), VirtualKey.used_requests < VirtualKey.request_limit).values(used_requests=VirtualKey.used_requests + 1))
            if result.rowcount != 1:
                raise HTTPException(429, "Request budget exhausted")
            event = UsageEvent(id=str(uuid.uuid4()), key_id=key.id, model=body.model, status="pending")
            session.add(event)
        payload = body.model_dump(exclude={"stream"})
        payload["stream"] = False
        response_data = None
        attempts = 0
        error_status = 502
        for attempt in range(2):
            attempts += 1
            try:
                response = app.state.provider_client.post(
                    settings.provider_base_url.rstrip("/") + "/chat/completions",
                    json=payload,
                    headers={"Authorization": f"Bearer {settings.provider_api_key}"},
                )
                if response.status_code == 200:
                    response_data = response.json()
                    break
                if response.status_code not in (429, 500, 502, 503, 504):
                    break
            except httpx.TimeoutException:
                # The provider may have processed the request. Do not risk a duplicate call.
                error_status = 504
                break
            except httpx.RequestError:
                break
            except ValueError:
                break
        input_tokens = output_tokens = 0
        status = "failed"
        if isinstance(response_data, dict):
            usage = response_data.get("usage") or {}
            if isinstance(usage, dict) and isinstance(usage.get("prompt_tokens"), int) and isinstance(usage.get("completion_tokens"), int) and usage["prompt_tokens"] >= 0 and usage["completion_tokens"] >= 0 and isinstance(response_data.get("choices"), list):
                input_tokens = usage["prompt_tokens"]
                output_tokens = usage["completion_tokens"]
                status = "succeeded"
        with sessions.begin() as session:
            event = session.get(UsageEvent, event.id)
            event.status = status
            event.input_tokens = input_tokens
            event.output_tokens = output_tokens
            event.estimated_cost_microusd = cost_microusd(settings, input_tokens, output_tokens)
            event.provider_attempts = attempts
        if status != "succeeded":
            raise HTTPException(error_status, "Provider unavailable or returned an invalid response")
        return response_data

    return app


app = create_app()
