"""End-to-end checks against the six RUNNING services (start them with start-all.bat first).

Run from pit-platform:  .venv\\Scripts\\python -m pytest tests -q
Read-only except for logins: it never changes application data.
"""
import re

import httpx
import pytest

APPS = {
    "messenger": {"web": "http://localhost:3100", "api": "http://localhost:8101", "db": "mysql"},
    "booking": {"web": "http://localhost:3101", "api": "http://localhost:8102", "db": "mongodb"},
    "inventory": {"web": "http://localhost:3102", "api": "http://localhost:8103", "db": "sqlite"},
}


def fast(url):
    """Request 127.0.0.1 directly: Windows tries IPv6 ::1 for localhost first, costing ~2 s per call."""
    return url.replace("localhost", "127.0.0.1")


def get(url, **kw):
    try:
        return httpx.get(fast(url), timeout=5, **kw)
    except httpx.ConnectError:
        pytest.fail(f"{url} is not running. Start all services with start-all.bat")


@pytest.mark.parametrize("name", APPS)
def test_frontend_served_on_own_port(name):
    r = get(APPS[name]["web"] + "/")
    assert r.status_code == 200 and "<title>" in r.text
    assert get(APPS[name]["web"] + "/app.js").status_code == 200


@pytest.mark.parametrize("name", APPS)
def test_frontend_points_only_to_its_own_api(name):
    config = get(APPS[name]["web"] + "/config.js").text
    urls = re.findall(r"https?://[^\"']+", config)
    assert urls == [APPS[name]["api"]]


@pytest.mark.parametrize("name", APPS)
def test_api_health_reports_its_database(name):
    body = get(APPS[name]["api"] + "/api/health").json()
    assert body["status"] == "ok" and body["database"] == APPS[name]["db"]


@pytest.mark.parametrize("name", APPS)
def test_cors_allows_only_the_matching_frontend(name):
    api = APPS[name]["api"] + "/api/health"
    for other, cfg in APPS.items():
        r = httpx.options(fast(api), headers={"Origin": cfg["web"], "Access-Control-Request-Method": "GET"}, timeout=5)
        allowed = r.headers.get("access-control-allow-origin") == cfg["web"]
        assert allowed == (other == name), f"{cfg['web']} -> {api}"


def test_three_distinct_database_engines():
    versions = {n: get(c["api"] + "/api/health").json() for n, c in APPS.items()}
    assert {v["database"] for v in versions.values()} == {"mysql", "mongodb", "sqlite"}
    assert versions["booking"]["replica_set"], "MongoDB must run as a replica set for transactions"


def test_seeded_data_persists_across_restarts():
    """Data written by the setup scripts is still served by freshly started APIs."""
    login = httpx.post(fast(APPS["messenger"]["api"]) + "/api/auth/login",
                       json={"login": "alice", "password": "password123"}, timeout=5)
    assert login.status_code == 200
    convos = get(APPS["messenger"]["api"] + "/api/conversations",
                 headers={"Authorization": f"Bearer {login.json()['token']}"}).json()
    assert any(c["title"] == "Release 2.4 war room" for c in convos)
    assert len(get(APPS["booking"]["api"] + "/api/services").json()) >= 5
    assert get(APPS["inventory"]["api"] + "/api/transactions").json()["total"] >= 100


def test_invalid_requests_return_clear_errors():
    assert get(APPS["messenger"]["api"] + "/api/conversations").status_code == 401
    assert get(APPS["booking"]["api"] + "/api/services/not-an-id").status_code == 422
    r = httpx.post(fast(APPS["inventory"]["api"]) + "/api/stock/out", json={"product_id": 1, "quantity": -3, "reason": ""}, timeout=5)
    assert r.status_code == 422 and "quantity" in r.json()["detail"]
