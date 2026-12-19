"""Daily incident reporting, original files, work-order boundaries and resolution history."""

import csv
import hashlib
import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from threading import Barrier
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from server import files
from server.core import one
from server.main import app

API = "/api/incidents"


def ok(response):
    assert response.is_success, response.text[:500]
    return response.json()


def report(**values):
    return {"title": "轴承异响-" + uuid4().hex, "description": "试转时驱动端出现周期性异响", **values}


def create(client, **values):
    return ok(client.post(API, json=report(**values)))


def upload(client, data, originals):
    return client.post(
        API + "/report",
        data={"data": json.dumps(data, ensure_ascii=False)},
        files=[("files", pair) for pair in originals],
    )


def query(client, **params):
    return ok(client.get(API, params=params))


def detail(client, doc):
    return ok(client.get(f"{API}/{doc['id']}"))


def act(client, doc, action, note="", **values):
    return client.post(
        f"{API}/{doc['id']}/{action}", json={"version": doc["version"], "note": note, **values}
    )


def advance(client, doc, action, status, note, **values):
    result = ok(act(client, doc, action, note, **values))
    assert (result["id"], result["version"], result["status"]) == (doc["id"], doc["version"] + 1, status)
    assert len(result["events"]) == len(doc["events"]) + 1
    assert result["events"][:-1] == doc["events"]
    event = result["events"][-1]
    assert event["action"] and event["note"] == note
    assert (event["version"], event["from_status"], event["to_status"]) == (
        result["version"],
        doc["status"],
        status,
    )
    return result


def user_id(db, name):
    return one(db, "SELECT id FROM users WHERE username=:name", name=name)["id"]


def scoped_account(client, scope, role):
    username = "work_" + uuid4().hex
    person = dict(
        username=username, password=os.environ["DEMO_PASSWORD"], name="限工单", role=role, scope=scope
    )
    return username, ok(client.post("/api/people", json=person))["id"]


def test_creation_defaults_validation_and_protected_fields(client):
    future = datetime.now(ZoneInfo("Asia/Shanghai")) + timedelta(days=1)
    data = report()
    invalid = [
        {"title": "   "},
        {"title": "甲" * 101},
        {"description": "\n"},
        {"description": "乙" * 3001},
        {"category": "未分类"},
        {"severity": "未知等级"},
        {"occurred_at": "日期"},
        {"occurred_at": future.isoformat()},
        {"quantity": -1},
        {"quantity": 1.25},
        {"quantity": True},
        {"quantity": 2147483648},
        {"client_request_id": "invalid"},
    ]
    for fields in invalid:
        response = client.post(API, json={**data, **fields})
        assert response.status_code == 422, (fields, response.text[:200])
    assert client.post(API, json={"title": data["title"]}).status_code == 422
    assert client.post(API, json={"description": data["description"]}).status_code == 422
    assert client.post(API + "/report", data={"data": "{"}).status_code == 422
    assert upload(client, {**data, "title": ""}, [("报告.pdf", b"%PDF-1.4\n%%EOF")]).status_code == 422
    assert query(client, q=data["title"])["total"] == 0
    doc = create(client, title="异常" + uuid4().hex + "甲" * 66, description="乙" * 3000, quantity=0)
    assert doc["no"] and (doc["status"], doc["version"]) == ("待处理", 1)
    assert (doc["category"], doc["severity"], doc["quantity"]) == ("其他", "一般", 0)
    assert len(doc["events"]) == 1 and doc["events"][0]["action"]
    assert not doc["files"] and not doc["assignee_id"]
    assert detail(client, doc)["description"] == "乙" * 3000
    forged = report(reporter_id=999999, assignee_id=999999, version=7, status="已关闭")
    assert client.post(API, json=forged).status_code == 422
    assert query(client, q=forged["title"])["total"] == 0


def test_simultaneous_reports_and_request_identity(client, login):
    data = report(client_request_id=str(uuid4()), location="试验台 3 号", containment="暂停试验")
    barrier = Barrier(3)

    def submit(_):
        barrier.wait(timeout=10)
        return ok(client.post(API, json=data))

    with ThreadPoolExecutor(3) as pool:
        docs = list(pool.map(submit, range(3)))
    assert len({(r["id"], r["no"]) for r in docs}) == 1
    assert sorted(r["replayed"] for r in docs) == [False, True, True]
    assert ok(upload(client, data, []))["id"] == docs[0]["id"]
    assert query(client, q=data["title"])["total"] == 1
    assert client.post(API, json={**data, "description": "修改后的描述"}).status_code == 409
    original = detail(client, docs[0])
    assert original["description"] == data["description"] and len(original["events"]) == 1
    assert (original["location"], original["containment"]) == ("试验台 3 号", "暂停试验")
    updated = advance(client, original, "claim", "处理中", "现场处置")
    assert ok(client.post(API, json=data)) == {**updated, "replayed": True}
    login("assembler")
    other = ok(client.post(API, json=data))
    assert other["id"] != original["id"] and other["no"] != original["no"]
    assert other["reporter_id"] != original["reporter_id"]


def test_report_originals_atomic_failure_and_retry(client, db, monkeypatch):
    data = report(client_request_id=str(uuid4()))
    name = f"原件-{uuid4().hex}.pdf"
    originals = [(name, b"%PDF-1.4\n% first\n%%EOF"), (name, b"%PDF-1.4\n% second\n%%EOF")]

    def count_files():
        return one(db, "SELECT count(*) n FROM files WHERE name=:name", name=name)["n"]

    invalid = [originals[0], (name, b"not a document")]
    assert upload(client, data, invalid).status_code == 422
    assert upload(client, data, originals * 2 + [originals[0]]).status_code == 422
    assert query(client, q=data["title"])["total"] == count_files() == 0

    # Fail the second physical write, after the first file has been stored.
    original_write = files.storage.write
    paths = []

    def fail_second(key, content):
        if paths:
            raise HTTPException(503, "隔离测试模拟附件卷写入失败")
        original_write(key, content)
        paths.append(files.storage.path(key))

    with monkeypatch.context() as patch:
        patch.setattr(files.storage, "write", fail_second)
        assert upload(client, data, originals).status_code == 503
    assert len(paths) == 1 and not paths[0].exists()
    assert query(client, q=data["title"])["total"] == count_files() == 0

    doc = ok(upload(client, data, originals))
    retry = ok(upload(client, data, originals))
    assert retry["id"] == doc["id"] and retry["no"] == doc["no"]
    assert {f["id"] for f in retry["files"]} == {f["id"] for f in doc["files"]}
    assert upload(client, data, [originals[0], (name, b"%PDF-1.4\n% changed\n%%EOF")]).status_code == 409
    assert upload(client, data, [originals[0], ("重命名.pdf", originals[1][1])]).status_code == 409
    assert client.post(API, json=data).status_code == 409
    assert count_files() == 2 and query(client, q=data["title"])["total"] == 1
    expected = {hashlib.sha256(content).hexdigest(): content for _, content in originals}
    stored = detail(client, doc)["files"]
    assert len(stored) == 2 and {f["sha256"] for f in stored} == set(expected)
    for item in stored:
        response = client.get(f"/api/files/{item['id']}")
        assert item["name"] == name and response.is_success
        assert response.content == expected[item["sha256"]]


def test_combined_attachment_size_limit(client):
    data = report()
    content = b"%PDF-1.4\n" + b"x" * (10 * 1024 * 1024) + b"\n%%EOF"
    result = upload(client, data, [("a.pdf", content), ("b.pdf", content)])
    assert result.status_code == 413
    assert query(client, q=data["title"])["total"] == 0


def test_inspection_link_scope_and_original_authorization(client, login):
    tag = uuid4().hex
    local = ok(client.post("/api/inspections", json={"code": "S-001"}))
    external = ok(client.post("/api/inspections", json={"code": "M-004"}))
    linked = create(client, title=tag + "关联", inspection_id=local["id"])
    assert (linked["inspection_id"], linked["code"], linked["work_order"]) == (
        local["id"],
        "S-001",
        "WO-086",
    )
    for mismatch in ({"code": "S-002"}, {"work_order": "WO-087"}):
        result = client.post(API, json=report(inspection_id=local["id"], **mismatch))
        assert result.status_code == 422
    assert ok(client.get(f"/api/inspections/{local['id']}")) == local
    hidden = ok(
        upload(
            client,
            report(title=tag + "外部", inspection_id=external["id"]),
            [("记录.pdf", b"%PDF-1.4\n%%EOF")],
        )
    )
    download = f"/api/files/{hidden['files'][0]['id']}"
    assert client.get(download).is_success
    username, limited = scoped_account(client, "WO-086", "inspector")
    for doc, allowed in [(linked, True), (hidden, False)]:
        options = ok(client.get(f"{API}/{doc['id']}/assignees"))
        assert (limited in {row["id"] for row in options}) == allowed
        assert not any(user["role"] in {"engineer", "service"} for user in options)
    assert act(client, hidden, "assign", "跨工单指派", assignee_id=limited).status_code == 422
    login(username)
    assert detail(client, linked)["id"] == linked["id"]
    assert client.get(f"{API}/{linked['id']}/assignees").status_code == 403
    mine = create(client, title=tag + "本地")
    assert mine["work_order"] == "WO-086" and mine["reporter_id"] == limited
    for forbidden in ({"code": "M-004"}, {"work_order": "WO-087"}, {"inspection_id": external["id"]}):
        assert client.post(API, json=report(**forbidden)).status_code in (403, 404)
    assert {d["id"] for d in query(client, q=tag)["items"]} == {mine["id"], linked["id"]}
    assert query(client, inspection_id=external["id"])["total"] == 0
    assert client.get(f"{API}/{hidden['id']}").status_code in (403, 404)
    assert act(client, hidden, "claim").status_code in (403, 404)
    assert client.get(API + "/export").status_code == 403
    for suffix in ("", "?preview=true", "?thumb=true"):
        assert client.get(download + suffix).status_code in (403, 404)


@pytest.mark.parametrize("role", ["engineer", "service"])
def test_read_only_roles(client, login, role):
    doc = create(client, code="S-001")
    login(role)
    assert detail(client, doc)["id"] == doc["id"]
    assert query(client, q=doc["title"])["total"] == 1
    assert client.post(API, json=report()).status_code == 403
    assert upload(client, report(), [("记录.pdf", b"%PDF-1.4\n%%EOF")]).status_code == 403
    assert act(client, doc, "claim").status_code == 403
    assert act(client, doc, "void", "越权作废").status_code == 403
    export = client.get(API + "/export", params={"q": doc["title"]})
    assert export.status_code == (200 if role == "engineer" else 403)


def test_competing_claims_and_stale_actions(client):
    doc = create(client)
    barrier = Barrier(2)

    def claim(actor):
        uid = ok(actor.get("/api/me"))["id"]
        barrier.wait(timeout=10)
        return uid, act(actor, doc, "claim", "现场认领")

    with TestClient(app) as other, ThreadPoolExecutor(2) as pool:
        ok(
            other.post(
                "/api/login", json={"username": "assembler", "password": os.environ["DEMO_PASSWORD"]}
            )
        )
        results = list(pool.map(claim, [client, other]))
    assert sorted(r.status_code for _, r in results) == [200, 409]
    winner = next(uid for uid, response in results if response.is_success)
    assert act(client, doc, "void", "过期请求").status_code == 409
    saved = detail(client, doc)
    assert (saved["assignee_id"], saved["version"], saved["status"]) == (winner, 2, "处理中")
    assert len(saved["events"]) == 2


def test_assignment_return_resolution_and_audit(client, login, db):
    assembler = user_id(db, "assembler")
    inspector = user_id(db, "inspector")
    login("assembler")
    doc = create(client, code="S-001", category="装配")
    assert act(client, doc, "assign", "自行指派", assignee_id=assembler).status_code == 403
    login("supervisor")
    assert act(client, doc, "assign", "缺少负责人").status_code == 422
    assert act(client, doc, "assign", "错误角色", assignee_id=user_id(db, "engineer")).status_code == 422
    doc = advance(client, doc, "assign", "处理中", "安排拆检", assignee_id=assembler)
    assert doc["assignee_id"] == assembler
    doc = advance(client, doc, "assign", "处理中", "改派复测", assignee_id=inspector)
    assert doc["assignee_id"] == inspector
    login("assembler")
    assert act(client, doc, "resolve", "不再由本人处理").status_code == 403
    login("inspector")
    assert act(client, doc, "resolve", "   ").status_code == 422
    doc = advance(client, doc, "resolve", "待复核", "已复测")
    assert doc["resolution"] == "已复测"
    assert act(client, doc, "close", "本人关闭").status_code == 403
    login("supervisor")
    assert act(client, doc, "return").status_code == 422
    doc = advance(client, doc, "return", "处理中", "补充异响排查记录")
    assert doc["resolution"] == "" and doc["assignee_id"] == inspector
    login("inspector")
    doc = advance(client, doc, "resolve", "待复核", "已消除异响，复测正常")
    login("admin")
    assert act(client, doc, "close").status_code == 422
    doc = advance(client, doc, "close", "已关闭", "核对原始记录完成")
    assert act(client, doc, "void", "不可再作废").status_code == 409
    final = detail(client, doc)
    assert final["resolution"] == "已消除异响，复测正常"
    assert final["closed_at"]
    assert len(final["events"]) == final["version"] == 7
    assert {"已复测", "补充异响排查记录", "已消除异响，复测正常"} <= {e["note"] for e in final["events"]}
    logs = ok(client.get("/api/audit", params={"q": doc["no"]}))
    actions = [row["action"] for row in logs["items"] if row["target"] == doc["no"]]
    assert list(reversed(actions)) == [event["action"] for event in final["events"]]


def test_separation_of_review_and_void_reason(client, login):
    doc = create(client)
    login("supervisor")
    doc = advance(client, doc, "claim", "处理中", "认领检查")
    doc = advance(client, doc, "resolve", "待复核", "完成检查")
    for action in ("close", "return"):
        assert act(client, doc, action, "自审").status_code == 403
    login("admin")
    advance(client, doc, "close", "已关闭", "独立复核通过")
    duplicate = create(client)
    assert act(client, duplicate, "void", "  ").status_code == 422
    voided = advance(client, duplicate, "void", "已作废", "重复上报")
    assert act(client, voided, "claim").status_code == 409
    assert detail(client, voided)["status"] == "已作废"


def test_filters_shanghai_calendar_and_pagination(client, login):
    tag = uuid4().hex
    sheet = ok(client.post("/api/inspections", json={"code": "S-001"}))
    a = create(
        client,
        title=tag + "甲",
        category="加工",
        severity="紧急",
        inspection_id=sheet["id"],
        occurred_at="2024-02-09T16:00:00Z",
    )
    b = create(
        client,
        title=tag + "乙",
        category="加工",
        severity="严重",
        code="S-002",
        occurred_at="2024-02-10T23:59:59",
    )
    b = advance(client, b, "claim", "处理中", "跟进现场")
    login("inspector")
    c = create(
        client,
        title=tag + "丙",
        category="设备",
        severity="紧急",
        code="M-004",
        occurred_at="2024-02-11T00:00:00",
    )

    def expect(*docs, **params):
        data = query(client, q=tag, **params)
        assert data["total"] == len(docs)
        assert {r["id"] for r in data["items"]} == {r["id"] for r in docs}

    expect(a, b, c)
    expect(a, b, start="2024-02-10", end="2024-02-10")
    expect(a, c, status="待处理", severity="紧急")
    expect(a, category="加工", severity="紧急")
    expect(a, inspection_id=sheet["id"])
    expect(b, code="S-002")
    expect(code="S-00")
    expect(c, mine=True)
    expect(status="处理中", category="设备")
    ordered = query(client, q=tag, sort="occurred_at", order="asc")
    assert [row["id"] for row in ordered["items"]] == [a["id"], b["id"], c["id"]]
    assert client.get(API, params={"start": "2024-02-11", "end": "2024-02-10"}).status_code == 422
    pages = [query(client, q=tag, page=page, size=2) for page in (1, 2, 3)]
    assert [p["total"] for p in pages] == [3, 3, 3]
    assert [len(p["items"]) for p in pages] == [2, 1, 0]
    assert {row["id"] for p in pages for row in p["items"]} == {a["id"], b["id"], c["id"]}


def test_scoped_daily_summary_filters_and_csv_audit(client, login, db):
    tag = uuid4().hex[:12]
    order, motor, serial = "WO-" + tag, "M-" + tag, "F-" + tag
    obj = dict(code=motor, kind="整机", work_order=order, serial_no=serial)
    ok(client.post("/api/objects", json=obj))
    username, uid = scoped_account(client, order, "supervisor")
    urgent = create(client, code=serial, severity="紧急", title="=风险-" + tag, quantity=0)
    create(client, code="M-004", severity="紧急", title="外部-" + tag)
    login(username)
    assert query(client, code=motor)["items"][0]["id"] == urgent["id"]
    assert query(client, code=serial)["items"][0]["code"] == motor
    urgent = advance(client, urgent, "claim", "处理中", "排查异响")
    waiting = create(client, title="历史上报-" + tag, occurred_at="2024-03-05T10:00")
    waiting = advance(client, waiting, "claim", "处理中", "现场确认")
    waiting = advance(client, waiting, "resolve", "待复核", "已处置")
    obsolete = create(client, title="废单-" + tag, occurred_at="2024-03-01T11:00")
    advance(client, obsolete, "void", "已作废", "误报")
    summary = ok(client.get(API + "/summary"))
    assert summary == ok(client.get("/api/home"))["incidents"]
    assert (summary["pending"], summary["assigned"], summary["urgent"], summary["review"]) == (2, 1, 1, 1)
    assert summary["today"] == query(client, start=summary["date"], end=summary["date"])["total"]
    assert [r["id"] for r in query(client, assigned=True)["items"]] == [urgent["id"]]
    params = {"q": tag, "pending": True, "order": "asc"}
    page = query(client, **params, size=1)
    assert page["total"] == 2 and len(page["items"]) == 1
    result = client.get(API + "/export", params=params)
    assert result.is_success and result.content.startswith(b"\xef\xbb\xbf")
    entries = list(csv.DictReader(io.StringIO(result.content.decode("utf-8-sig"))))
    assert [row["异常单号"] for row in entries] == [waiting["no"], urgent["no"]]
    assert entries[1]["标题"] == "'" + urgent["title"] and entries[1]["影响数量"] == "0"
    assert entries[1]["工单"] == order and entries[1]["出厂编号"] == serial
    event = one(
        db,
        "SELECT after_data FROM audit_log WHERE user_id=:uid AND action='导出每日异常' ORDER BY id DESC LIMIT 1",
        uid=uid,
    )
    assert event["after_data"]["q"] == tag and event["after_data"]["pending"] is True
