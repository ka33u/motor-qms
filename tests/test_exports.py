import secrets

from fastapi.testclient import TestClient

from server.admin import recover_exports
from server.core import Session, one
from server.main import app


def test_export_history_scoped_to_owner_and_range(client):
    key = secrets.token_hex(7)
    pwd = secrets.token_urlsafe(16)
    user = dict(username="engineer_" + key, role="engineer", name="明细导出", scope="WO-086", active=True)
    uid = client.post("/api/people", json={**user, "password": pwd}).json()["id"]
    with TestClient(app) as member:
        credentials = dict(username=user["username"], password=pwd)
        assert member.post("/api/login", json=credentials).is_success
        filters = dict(q="M-001", sort="inspected_at", order="asc")
        eid = member.post("/api/exports", json=filters).json()["id"]
        path = f"/api/exports/{eid}/download"
        r = member.get("/api/exports").json()
        assert r["total"] == 1 and r["items"][0]["id"] == eid
        assert r["items"][0]["filters"] == filters
        assert r["items"][0]["state"] == "已完成"
        assert member.get(path).is_success
        assert client.get(path).status_code == 404
        assert eid not in [job["id"] for job in client.get("/api/exports").json()["items"]]
        assert client.put(
            f"/api/people/{uid}", json={**user, "account_version": 1, "scope": "WO-087"}
        ).is_success
        assert member.post("/api/login", json=credentials).is_success
        assert member.get("/api/exports").json()["total"] == 0
        assert member.get(path).status_code == 404
        assert client.put(
            f"/api/people/{uid}", json={**user, "account_version": 2, "role": "service"}
        ).is_success
        assert member.post("/api/login", json=credentials).is_success
        assert member.get("/api/exports").status_code == member.get(path).status_code == 403


def test_expired_export_and_interrupted_job(client):
    uid = client.get("/api/me").json()["id"]
    with Session.begin() as db:
        expired, pending = [
            one(
                db,
                """INSERT INTO exports(created_by,scope,filters,state)
                      VALUES(:u,'','{}',:state) RETURNING id""",
                u=uid,
                state=state,
            )["id"]
            for state in ["已完成", "处理中"]
        ]
    recover_exports()
    assert client.get(f"/api/exports/{expired}").json()["state"] == "已过期"
    assert client.get(f"/api/exports/{expired}/download").status_code == 410
    assert client.get(f"/api/exports/{pending}").json()["state"] == "失败"
    assert client.get(f"/api/exports/{pending}/download").status_code == 409
    items = client.get("/api/exports").json()["items"]
    assert [j["state"] for j in items[:2]] == ["失败", "已过期"]
