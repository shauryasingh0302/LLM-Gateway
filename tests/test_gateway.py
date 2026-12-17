import os
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal

import httpx
from fastapi.testclient import TestClient

os.environ.setdefault("ADMIN_TOKEN", "test-admin-token-at-least-thirty-two-chars")
os.environ.setdefault("PROVIDER_API_KEY", "test-provider-secret")

from gateway.app import create_app  # noqa: E402
from gateway.config import Settings  # noqa: E402


ADMIN = {"Authorization": "Bearer test-admin-token-at-least-thirty-two-chars"}


def setup(tmp_path, handler, limit=2):
    settings = Settings(
        database_url=f"sqlite:///{(tmp_path / 'test.db').as_posix()}",
        admin_token=ADMIN["Authorization"][7:],
        provider_api_key="test-provider-secret",
        model="test-model",
        input_usd_per_million=Decimal("0.40"),
        output_usd_per_million=Decimal("1.60"),
    )
    app = create_app(settings, httpx.MockTransport(handler))
    client = TestClient(app)
    created = client.post("/admin/keys", headers=ADMIN, json={"name": "demo", "request_limit": limit})
    assert created.status_code == 201
    key = created.json()
    return client, key


def request(client, key):
    return client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer " + key["key"]},
        json={"model": "test-model", "messages": [{"role": "user", "content": "Hi"}]},
    )


def success_handler(request):
    assert request.headers["authorization"] == "Bearer test-provider-secret"
    return httpx.Response(200, json={"id": "chat-1", "choices": [{"message": {"role": "assistant", "content": "Hello"}}], "usage": {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}})


def test_proxy_budget_and_usage(tmp_path):
    client, key = setup(tmp_path, success_handler, limit=1)
    assert client.post("/admin/keys", json={"name": "bad", "request_limit": 1}).status_code == 401
    assert request(client, key).status_code == 200
    assert request(client, key).status_code == 429
    usage = client.get(f"/admin/keys/{key['id']}/usage", headers=ADMIN).json()
    assert usage["used_requests"] == 1
    assert usage["total_logged_requests"] == 1
    assert usage["input_tokens"] == 100
    assert usage["output_tokens"] == 50
    assert usage["estimated_cost_usd"] == "0.00012"
    assert usage["recent_requests"][0]["status"] == "succeeded"
    assert key["key"] not in str(usage)


def test_retry_then_fail_and_log(tmp_path):
    calls = []

    def failing_handler(request):
        calls.append(request)
        return httpx.Response(503, json={"error": "unavailable"})

    client, key = setup(tmp_path, failing_handler)
    response = request(client, key)
    assert response.status_code == 502
    assert len(calls) == 2
    usage = client.get(f"/admin/keys/{key['id']}/usage", headers=ADMIN).json()
    assert usage["used_requests"] == 1
    assert usage["recent_requests"][0]["status"] == "failed"
    assert usage["recent_requests"][0]["provider_attempts"] == 2


def test_concurrent_requests_cannot_exceed_cap(tmp_path):
    client, key = setup(tmp_path, success_handler, limit=1)
    with ThreadPoolExecutor(max_workers=8) as pool:
        statuses = list(pool.map(lambda _: request(client, key).status_code, range(8)))
    assert statuses.count(200) == 1
    assert statuses.count(429) == 7
    usage = client.get(f"/admin/keys/{key['id']}/usage", headers=ADMIN).json()
    assert usage["used_requests"] == 1


def test_timeout_is_not_retried(tmp_path):
    calls = []

    def timed_out(request):
        calls.append(request)
        raise httpx.ReadTimeout("timed out")

    client, key = setup(tmp_path, timed_out)
    assert request(client, key).status_code == 504
    assert len(calls) == 1
    usage = client.get(f"/admin/keys/{key['id']}/usage", headers=ADMIN).json()
    assert usage["recent_requests"][0]["provider_attempts"] == 1
