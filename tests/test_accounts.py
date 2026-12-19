import json
import secrets

from fastapi.testclient import TestClient

from server.main import app


def password():
    return secrets.token_urlsafe(18)


def create(client, must_change=True):
    name = "qc" + secrets.token_hex(6)
    data = dict(
        username=name,
        name="工位账号",
        password=" " + password() + " ",
        role="inspector",
        scope="WO-086",
        must_change=must_change,
    )
    res = client.post("/api/people", json=data)
    assert res.is_success, res.text
    return name, data["password"], res.json()["id"]


def login(client, username, password, status=200):
    r = client.post("/api/login", json=dict(username=username, password=password))
    assert r.status_code == status, r.text
    return r.json()


def info(admin, name):
    response = admin.get("/api/people", params=dict(q=name))
    response.raise_for_status()
    return response.json()["items"][0]


def edit(row, **fields):
    return {
        **{k: row[k] for k in ("username", "name", "role", "active", "scope", "account_version")},
        **fields,
    }


def test_temporary_password_restricted_and_private(client):
    name, initial, uid = create(client)
    new = password()
    with TestClient(app) as person, TestClient(app) as second:
        assert login(person, name, initial)["must_change"]
        login(second, name, initial)
        assert person.get("/api/me").json()["must_change"]
        for url in ("home", "account", "people", "audit", "trace?code=M-001", "files/1", "readings"):
            assert person.get("/api/" + url).status_code == 403, url
        assert (
            person.post(
                "/api/account/password", json=dict(current_password=initial, new_password=initial)
            ).status_code
            == 422
        )
        bad = person.post("/api/account/password", json=dict(current_password=initial, new_password="p"))
        assert bad.status_code == 422 and initial not in bad.text
        assert (
            person.post(
                "/api/account/password", json=dict(current_password=password(), new_password=new)
            ).status_code
            == 422
        )
        assert person.post(
            "/api/account/password", json=dict(current_password=initial, new_password=new)
        ).is_success
        assert person.get("/api/me").status_code == second.get("/api/me").status_code == 401
        login(person, name, initial, 401)
        assert not login(person, name, new)["must_change"]
        assert person.get("/api/home").is_success
        assert person.post(f"/api/people/{uid}/revoke").status_code == 403
        assert (
            person.post(
                f"/api/people/{uid}/password", json=dict(password=initial, account_version=2)
            ).status_code
            == 403
        )
        row = info(client, name)
        assert row["session_count"] == 1 and row["last_login_at"]
        assert not any(k in row for k in ("password", "password_hash", "token"))
        tmp = password()
        body = dict(account_version=row["account_version"], password=tmp)
        assert client.post(f"/api/people/{uid}/password", json=body).json()["revoked"] == 1
        assert person.get("/api/me").status_code == 401
        assert client.post(f"/api/people/{uid}/password", json=body).status_code == 409
        login(person, name, new, 401)
        assert login(person, name, tmp)["must_change"]
        assert person.get("/api/home").status_code == 403
        events = client.get("/api/audit", params={"q": name}).json()
        assert {"修改本人密码", "重置临时密码", "创建账号"} <= {e["action"] for e in events["items"]}
        for secret in (initial, new, tmp, "password_hash", "$argon2"):
            assert secret not in json.dumps(events)


def test_session_control_scope_filters_and_stale_writes(client):
    name, initial, uid = create(client, False)
    url = f"/api/people/{uid}"
    with TestClient(app) as first, TestClient(app) as second:
        login(first, name, initial)
        login(second, name, initial)
        assert first.get("/api/account").json()["session_count"] == 2
        assert first.post("/api/account/logout-others").json()["revoked"] == 1
        assert second.get("/api/me").status_code == 401
        assert first.get("/api/me").is_success
        row = info(client, name)
        assert client.put(url, json=edit(row, name="更名")).json()["revoked"] == 0
        assert first.get("/api/me").json()["name"] == "更名"
        assert client.put(url, json=edit(row, role="service")).status_code == 409
        assert client.put(url, json=edit(info(client, name), scope="WO-087")).json()["revoked"] == 1
        assert first.get("/api/me").status_code == 401
        assert login(first, name, initial)["scope"] == "WO-087"
        assert first.get("/api/trace?code=M-001").status_code == 403
        assert client.post(url + "/revoke").json()["revoked"] == 1
        assert first.get("/api/me").status_code == 401
        login(second, name, initial)
        assert client.put(url, json=edit(info(client, name), active=False)).json()["revoked"] == 1
        assert second.get("/api/me").status_code == 401
        login(first, name, initial, 401)
        for role, active, n in [("inspector", False, 1), ("inspector", True, 0), ("service", False, 0)]:
            assert (
                client.get("/api/people", params=dict(q=name, role=role, active=active)).json()["total"] == n
            )


def test_admin_self_protection_and_errors(client):
    actor = client.get("/api/me").json()
    row = next(r for r in client.get("/api/people?q=admin").json()["items"] if r["id"] == actor["id"])
    url = f"/api/people/{actor['id']}"
    for change in [dict(role="inspector"), dict(active=False)]:
        assert client.put(url, json=edit(row, **change)).status_code == 409
    assert client.post(url + "/revoke").status_code == 409
    assert (
        client.post(
            url + "/password", json=dict(password=password(), account_version=row["account_version"])
        ).status_code
        == 409
    )
    secret = password()
    invalid = client.post("/api/people", json=dict(name="示例", password=secret))
    assert invalid.status_code == 422 and secret not in invalid.text
    assert client.get("/api/home").is_success
