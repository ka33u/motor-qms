"""Quality controls shared by operator entry, import preview and final submission."""

import csv
import io
import secrets
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from server.core import one
from server.main import app


def ok(response):
    assert response.is_success, response.text
    return response.json()


def draft(client, **overrides):
    process = "质检测试-" + uuid4().hex[:12]
    item = dict(code="D", name="演练尺寸", type="number", min="0", max="1", unit="mm")
    return ok(
        client.post(
            "/api/templates",
            json=dict(
                name=process,
                kind="轴承",
                process=process,
                effective="2000-01-01",
                items=[{**item, **overrides}],
            ),
        )
    )


def publish(client, **overrides):
    item = draft(client, **overrides)
    return ok(client.post(f"/api/templates/{item['id']}/publish", json={"updated_at": item["updated_at"]}))


def file_for(template, samples):
    buf = io.StringIO(newline="")
    writer = csv.writer(buf)
    writer.writerow(
        [
            "来源系统",
            "设备流水",
            "业务行标识",
            "对象编号",
            "检验时间",
            "项目代码",
            "实测值",
            "单位",
            "工序",
            "样件号",
            "测点",
        ]
    )
    run = uuid4().hex
    for index, (sample, point, raw) in enumerate(samples):
        writer.writerow(
            [
                "隔离验收",
                run,
                str(index),
                "B-1208",
                "2026-12-01",
                "D",
                raw,
                "mm",
                template["process"],
                sample,
                point,
            ]
        )
    return buf.getvalue().encode("utf-8-sig")


def upload(client, stage, content, token=""):
    return client.post(
        f"/api/imports/{stage}", data={"token": token}, files={"file": ("测试.csv", content, "text/csv")}
    )


def test_import_sample_identities_and_repeat_confirmation(client):
    template = publish(client, repeat=2)
    labels = ["2", "099", "99", "样件-B"]
    values = [(label, point, "0") for label in labels for point in ("X", "Y")]
    payload = file_for(template, values)
    preview = ok(upload(client, "preview", payload))
    assert not preview["errors"] and {r["sample_count"] for r in preview["rows"]} == {4}
    first = ok(upload(client, "confirm", payload, preview["token"]))
    path = f"/api/inspections/{first['records'][0]['id']}"
    saved = ok(client.get(path))
    assert saved["details"]["抽样数"] == 4
    assert [(r["sample"], r["point"], r["raw"]) for r in saved["readings"]] == values
    assert not saved["issues"] and saved["result"] == "合格"
    assert ok(client.post(path + "/submit", json={"updated_at": saved["updated_at"]}))["status"] == "待复核"
    repeated = ok(upload(client, "confirm", payload, preview["token"]))
    assert repeated["records"] == first["records"] and repeated["created"] == 0
    assert upload(client, "confirm", payload, "invalid").status_code == 409


@pytest.mark.parametrize(
    "second,field",
    [
        (("", "轴端", "0.5"), "样件号"),
        (("另一个样件", "", "0.5"), "测点"),
        (("另一个样件", "其他点", "0.5"), "测点"),
        (("另一个样件", "轴端", "未测"), "实测值"),
    ],
)
def test_preview_flags_unsubmittable_original_row(client, second, field):
    template = publish(client, point="轴端")
    data = file_for(template, [("甲", "轴端", "0.5"), second])
    result = ok(upload(client, "preview", data))
    assert not result["token"] and result["created"] == 0
    errors = {row["line"]: row["errors"] for row in result["rows"] if row["errors"]}
    assert set(errors) == {3} and errors[3][0]["field"] == field
    assert upload(client, "confirm", data, "invalid").status_code == 409


def test_required_point_cannot_be_invented_or_replaced(client):
    template = publish(client, point="轴端")
    reading = dict(item_code="D", raw="0.1", sample="件-1")
    body = dict(
        code="B-1208",
        process=template["process"],
        template_id=template["id"],
        readings=[reading],
        details={"抽样数": 1},
    )
    first = ok(client.post("/api/inspections", json=body))
    path = f"/api/inspections/{first['id']}"
    assert first["readings"][0]["point"] == "" and first["result"] == "待判定"
    assert any("测点" in issue for issue in first["issues"])
    assert client.post(path + "/submit", json={"issues": []}).status_code == 422
    other = {**reading, "point": "其他点"}
    changed = ok(client.put(path, json={"readings": [other]}))
    assert changed["result"] == "待判定" and client.post(path + "/submit").status_code == 422
    ok(client.put(path, json={"readings": [other, {**reading, "point": "轴端"}]}))
    assert ok(client.post(path + "/submit"))["result"] == "合格"


def test_incomplete_repeat_and_missing_rule_are_distinct(client, login):
    template = publish(client, min=None, max=None, repeat=2)
    partial = file_for(template, [("07", "X", "0")])
    preview = ok(upload(client, "preview", partial))
    assert preview["errors"] and "2 个有效读数" in preview["rows"][0]["errors"][0]["reason"]
    data = file_for(template, [("07", "X", "0"), ("07", "Y", "0")])
    preview = ok(upload(client, "preview", data))
    assert not preview["errors"] and {r["result"] for r in preview["rows"]} == {"待判定"}
    batch = ok(upload(client, "confirm", data, preview["token"]))
    p = f"/api/inspections/{batch['records'][0]['id']}"
    record = ok(client.post(p + "/submit"))
    assert record["result"] == "待判定" and record["release"] == "未放行"
    login("supervisor")
    assert (
        client.post(p + "/approve", json={"release": "已放行", "reason": "不能替代规则"}).status_code == 422
    )


def test_stale_edit_and_publication_do_not_change_frozen_inspection(client):
    original = draft(client)
    t = f"/api/templates/{original['id']}"
    stale = {"updated_at": original["updated_at"]}
    edited = ok(client.put(t, json={**stale, "name": "修订草稿"}))
    assert client.put(t, json={**stale, "name": "过期改动"}).status_code == 409
    assert client.post(t + "/publish", json=stale).status_code == 409
    published = ok(client.post(t + "/publish", json={"updated_at": edited["updated_at"]}))
    assert client.post(t + "/disable", json=stale).status_code == 409
    readings = [dict(item_code="D", raw="0.5", sample="甲")]
    data = dict(code="B-1208", process=published["process"], readings=readings)
    first = ok(client.post("/api/inspections", json=data))
    p = f"/api/inspections/{first['id']}"
    stale = {"updated_at": first["updated_at"]}
    saved = ok(client.put(p, json={**stale, "device": "D01"}))
    assert client.post(p + "/submit", json=stale).status_code == 409
    payload = file_for(published, [("甲", "X", "0.5")])
    preview = ok(upload(client, "preview", payload))
    copy = ok(client.post(t + "/copy"))
    v2 = f"/api/templates/{copy['id']}"
    copy["items"][0]["max"] = "0.1"
    revised = ok(client.put(v2, json=copy))
    ok(client.post(v2 + "/publish", json={"updated_at": revised["updated_at"]}))
    assert upload(client, "confirm", payload, preview["token"]).status_code == 409
    current = ok(upload(client, "preview", payload))
    assert current["rows"][0]["result"] == "不合格"
    old = ok(client.post(p + "/submit", json={"updated_at": saved["updated_at"]}))
    assert old["result"] == "合格" and old["snapshot"]["version"] == 1


def inspection_request():
    return {
        "client_request_id": str(uuid4()),
        "code": "S-001",
        "details": {"机床": "试验设备", "备注": "幂等验证"},
        "readings": [{"item_code": "DIA_DE", "raw": "70.000"}],
    }


def test_concurrent_creation_retries_return_one_current_document(client, db):
    body = inspection_request()
    barrier = Barrier(4)

    def create(_):
        barrier.wait(timeout=10)
        return ok(client.post("/api/inspections", json=body))

    with ThreadPoolExecutor(4) as pool:
        attempts = list(pool.map(create, range(4)))
    first = attempts[0]
    assert len({(r["id"], r["no"]) for r in attempts}) == 1
    assert sorted(r["replayed"] for r in attempts) == [False, True, True, True]
    assert (
        one(
            db,
            "SELECT count(*) n FROM audit_log WHERE action='新建检验' AND target=:no",
            no=first["no"],
        )["n"]
        == 1
    )
    # A lost response might be retried after somebody has edited and submitted the draft.
    path = f"/api/inspections/{first['id']}"
    edited = ok(client.put(path, json={"updated_at": first["updated_at"], "device": "D02"}))
    submitted = ok(client.post(path + "/submit", json={"updated_at": edited["updated_at"]}))
    retry = dict(reversed(body.items()))
    retry["client_request_id"] = body["client_request_id"].upper()
    retry["details"] = dict(reversed(body["details"].items()))
    replay = ok(client.post("/api/inspections", json=retry))
    assert replay == {**submitted, "replayed": True}
    assert replay["device"] == "D02" and replay["status"] == "待复核"


def test_creation_key_conflict_does_not_change_original(client):
    body = inspection_request()
    original = ok(client.post("/api/inspections", json=body))
    for changed in ({"code": "S-002"}, {"readings": [{"item_code": "DIA_DE", "raw": "70.0"}]}):
        conflict = client.post("/api/inspections", json={**body, **changed})
        assert conflict.status_code == 409
        assert conflict.json()["inspection_id"] == original["id"]
        assert conflict.json()["no"] == original["no"] and original["no"] in conflict.json()["detail"]
    assert ok(client.post("/api/inspections", json=body)) == {**original, "replayed": True}


def test_creation_validation_and_legacy_callers(client, login):
    body = inspection_request()
    for invalid in ("", None, "non-uuid", 12345678901234567890123456789012):
        assert (
            client.post("/api/inspections", json={**body, "client_request_id": invalid}).status_code == 422
        )
    incorrect = [{**body["readings"][0], "unit": "kg"}]
    assert client.post("/api/inspections", json={**body, "readings": incorrect}).status_code == 422
    first = ok(client.post("/api/inspections", json=body))
    assert not first["replayed"]
    login("inspector")
    second = ok(client.post("/api/inspections", json=body))
    assert not second["replayed"] and first["id"] != second["id"]
    assert ok(client.post("/api/inspections", json=body))["id"] == second["id"]
    legacy = {k: v for k, v in body.items() if k != "client_request_id"}
    assert len({ok(client.post("/api/inspections", json=legacy))["id"] for _ in range(2)}) == 2
    login("engineer")
    assert client.post("/api/inspections", json=body).status_code == 403


def test_creation_replay_rechecks_current_work_order_permission(client):
    credentials = {"username": "idem" + uuid4().hex[:12], "password": secrets.token_urlsafe(16)}
    person = dict(**credentials, name="幂等验证员", role="inspector", scope="WO-086", must_change=False)
    uid = ok(client.post("/api/people", json=person))["id"]
    with TestClient(app) as actor:
        ok(actor.post("/api/login", json=credentials))
        body = inspection_request()
        original = ok(actor.post("/api/inspections", json=body))
        row = ok(client.get("/api/people", params={"q": credentials["username"]}))["items"][0]
        fields = {k: row[k] for k in ("username", "name", "role", "active", "account_version")}
        ok(client.put(f"/api/people/{uid}", json={**fields, "scope": "WO-087"}))
        ok(actor.post("/api/login", json=credentials))
        # Even a conflict response must not disclose a now-inaccessible document.
        for retry in (body, {**body, "code": "M-004"}):
            denied = actor.post("/api/inspections", json=retry)
            assert denied.status_code == 403
            assert "inspection_id" not in denied.json() and original["no"] not in denied.text
