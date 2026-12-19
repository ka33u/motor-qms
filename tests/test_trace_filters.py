"""Reverse tracing • store evidence rows separately from the affected motor count."""

import csv
import io
import os
from uuid import uuid4

import pytest

from server.core import Session, execute


def ok(response):
    assert response.status_code == 200, response.text[:500]
    return response.json()


def post(client, path, **body):
    return ok(client.post("/api/" + path, json=body))


def search(client, code, **params):
    return ok(client.get("/api/trace/motors", params={"code": code, **params}))


def export(client, code, **params):
    response = client.get("/api/trace/motors/export", params={"code": code, **params})
    assert response.status_code == 200, response.text[:500]
    assert response.content.startswith(b"\xef\xbb\xbf")
    return list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))


@pytest.fixture
def lot(client):
    key = uuid4().hex[:12]
    part = "B-" + key
    motors = [f"{key}-M-{i:02}" for i in range(13)]
    post(client, "objects", code=part, kind="轴承", is_batch=True, work_order=key, supplier_batch="=模拟批号")
    for i, motor in enumerate(motors):
        post(
            client,
            "objects",
            code=motor,
            kind="整机",
            work_order=key if i < 12 else "OUT-" + key,
            serial_no="SN" + motor,
            model="A%_01" if i == 0 else "A10001",
            customer="客户" + motor,
        )
    post(client, "issues", code=part, work_order=key, issued_at="2025-03-12T23:59:59")

    def install(index, start, end=None):
        args = {"motor": motors[index], "position": "驱动端"}
        link = post(client, "assemblies", **args, part=part, action="安装", time=start)["item"]
        if end:
            post(client, "assemblies", **args, action="拆下", time=end, current_id=link["id"], reason="拆检")

    install(0, "2025-03-10T10:00", "2025-03-11T00:00")
    install(0, "2025-03-12T08:00")
    install(1, "2025-03-11T12:00", "2025-03-12T00:00")
    install(12, "2025-03-13T00:00")
    return key, part, motors


def test_reverse_paging_and_evidence(client, lot):
    _key, part, motors = lot
    full = ok(client.get("/api/trace", params={"code": part}))
    first = ok(client.get("/api/trace", params={"code": part, "size": 3}))
    assert len(first["motors"]) == 3 and first["motors"] == full["motors"][:3]
    assert first["motor_stats"] == {
        "total": 14,
        "unique": 13,
        "counts": {"全部": 13, "确认装用": 2, "曾装后拆下": 2, "可能涉及": 10},
    }
    all_pages = [r for page in range(1, 6) for r in search(client, part, page=page, size=3)["items"]]
    assert all_pages == full["motors"]
    assert [r["evidence"] for r in all_pages[:3]] == ["确认装用", "曾装后拆下", "曾装后拆下"]
    assert search(client, part, q="A%_")["total"] == 2
    assert search(client, part, q="SN" + motors[1])["total"] == 1
    assert search(client, part, page=4, size=10)["items"] == []
    assert search(client, part, evidence="确认装用", order="desc")["items"][0]["code"] == motors[-1]
    assert search(client, part, evidence="可能涉及")["items"][0]["issued_at"].startswith("2025-03-12")
    assert search(client, part, evidence="曾装后拆下", q=motors[0])["unique"] == 1
    for kwargs in (
        {"size": 101},
        {"page": 0},
        {"order": "other"},
        {"evidence": "不明"},
        {"start": "2025-03-12", "end": "2025-03-11"},
    ):
        assert client.get("/api/trace/motors", params={"code": part, **kwargs}).status_code == 422
    assert client.get("/api/trace/motors", params={"code": motors[0]}).status_code == 422


def test_reverse_date_and_exports(client, lot):
    _, part, motors = lot

    def day(d):
        stamp = f"2025-03-{d}"
        return search(client, part, start=stamp, end=stamp, size=100)

    assert [r["code"] for r in day(10)["items"]] == [motors[0]]
    # Removed at midnight is excluded. Issued at 23:59:59 is included.
    assert [r["code"] for r in day(11)["items"]] == [motors[1]]
    assert day(12)["counts"] == {"全部": 11, "确认装用": 1, "曾装后拆下": 0, "可能涉及": 10}
    assert day(13)["total"] == 2
    options = {"start": "2025-03-12", "end": "2025-03-12", "order": "desc"}
    records = search(client, part, **options, size=100)["items"]
    exported = export(client, part, **options)
    assert [r["整机编号"] for r in exported] == [r["code"] for r in records]
    assert exported[0]["供方批号"] == "'=模拟批号" and exported[0]["领料时间"].startswith("2025-03-12")
    assert exported[-1]["客户"] == "客户" + motors[0]
    logs = ok(client.get("/api/audit", params={"q": part}))["items"]
    event = next(r for r in logs if r["action"] == "导出反查整机")
    assert event["after_data"]["筛选"]["start"] == "2025-03-12"
    assert event["after_data"]["含发运字段"]


def test_reverse_scope(client, login, lot):
    key, part, motors = lot
    username = "restricted_" + key
    post(
        client,
        "people",
        username=username,
        name="反查范围测试",
        password=os.environ["DEMO_PASSWORD"],
        scope=key,
        role="engineer",
        must_change=False,
    )
    login(username)
    result = search(client, part, size=100)
    assert result["total"] == 13 and result["unique"] == 12
    assert not any(r["customer"] or r["shipped_at"] for r in result["items"])
    records = export(client, part)
    assert len(records) == 13 and motors[-1] not in [r["整机编号"] for r in records]
    assert "客户" not in records[0] and "发运时间" not in records[0]
    for url in ("/api/trace/motors", "/api/trace/motors/export"):
        assert client.get(url, params={"code": "B-1208"}).status_code == 403
    login("inspector")
    assert client.get("/api/trace/motors/export", params={"code": part}).status_code == 403


def test_reverse_export_multiple_cursor_batches(client):
    key = uuid4().hex
    part = post(client, "objects", code=key, kind="轴承", is_batch=True, work_order=key)
    with Session.begin() as db:
        execute(
            db,
            """INSERT INTO objects(code,kind,work_order)
              SELECT :prefix||'-'||i,'整机',:prefix FROM generate_series(1,270) i""",
            prefix=key,
        )
        execute(
            db,
            "INSERT INTO issues(work_order,part_id,source) VALUES (:key,:pid,'模拟领料')",
            key=key,
            pid=part["id"],
        )
    assert len(search(client, key)["items"]) == 10
    result = export(client, key, evidence="可能涉及")
    assert len(result) == 270
    assert {r["整机编号"] for r in result} == {key + "-" + str(i) for i in range(1, 271)}
