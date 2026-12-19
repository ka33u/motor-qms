"""A04 • import correctness and A08 • reproducible local timings."""

import csv
import io
import json
import os
from time import perf_counter
from uuid import uuid4

from openpyxl import load_workbook
from sqlalchemy import text


def send(client, stage, blob, name="试验台.csv", **fields):
    return client.post("/api/imports/" + stage, data=fields, files={"file": (name, blob)})


def good(response):
    assert response.status_code == 200, response.text[:500]
    return response.json()


def sample(client, index):
    response = client.get(f"/api/imports/examples/{index}")
    assert response.status_code == 200
    return response.content


def sheet(blob, run, changes=None):
    wb = load_workbook(io.BytesIO(blob))
    for cell in wb.active["B"][1:]:
        cell.value = run
    for coordinate, value in (changes or {}).items():
        wb.active[coordinate] = value
    stream = io.BytesIO()
    wb.save(stream)
    return stream.getvalue()


def row_counts(db, run):
    # Scope assertions to this run even when the browser suite writes into the same test DB.
    return db.execute(
        text("""SELECT
        (SELECT count(*) FROM imports b JOIN files f ON f.id=b.file_id WHERE f.name LIKE :q),
        (SELECT count(*) FROM import_rows WHERE device_run LIKE :q),
        (SELECT count(*) FROM inspections WHERE details->>'设备流水' LIKE :q),
        (SELECT count(*) FROM files WHERE name LIKE :q)"""),
        {"q": "%" + run + "%"},
    ).one()


def test_a04_examples_and_repeat(client, db):
    for index in (1, 2, 3):
        source = sample(client, index)
        run = uuid4().hex
        name = f"检验{index}-{run}.xlsx"
        data = sheet(source, run)
        before = row_counts(db, run)
        preview = good(send(client, "preview", data, name))
        assert not preview["errors"] and preview["created"] == 1, preview
        assert row_counts(db, run) == before  # Closing the preview cancels without writing.
        changed = sheet(source, run, {"G2": "1.23"})
        assert send(client, "confirm", changed, name, token=preview["token"]).status_code == 409
        assert row_counts(db, run) == before
        confirmed = good(send(client, "confirm", data, name, token=preview["token"]))
        assert confirmed["created"] == 1
        after = row_counts(db, run)
        assert after == (before[0] + 1, before[1] + preview["total"], before[2] + 1, before[3] + 1)
        record = good(client.get(f"/api/inspections/{confirmed['records'][0]['id']}"))
        assert record["status"] == "草稿" and record["details"]["设备流水"] == run
        assert record["details"]["导入批次"] == confirmed["batch_no"]
        assert record["details"]["解析版本"] == preview["parser_version"]
        assert client.get(f"/api/files/{confirmed['file_id']}").content == data
        lines = good(client.get(f"/api/imports/{confirmed['id']}"))
        assert [r["row_no"] for r in lines] == list(range(2, preview["total"] + 2))
        repeated = good(send(client, "preview", data, name))
        assert repeated["duplicates"] == 1 and not repeated["errors"]
        duplicate = good(send(client, "confirm", data, name, token=repeated["token"]))
        assert duplicate["records"] == confirmed["records"] and duplicate["created"] == 0
        conflict = good(send(client, "preview", changed, name))
        assert conflict["rows"][0]["state"] == "冲突" and not conflict["token"]
        assert send(client, "confirm", changed, name, token=preview["token"]).status_code == 409
        assert row_counts(db, run) == after


def test_a04_errors_mapping_and_multi_object(client, db):
    run = uuid4().hex
    blob = sample(client, 4).replace(b"DEMO-", run.encode()).replace(b"SerialNo", b"MotorTag")
    before = row_counts(db, run)
    unmapped = good(send(client, "preview", blob))
    assert unmapped["errors"] and unmapped["rows"][0]["line"] == 1
    fields = {"name": f"试验台-{run}.csv", "mapping": json.dumps({"code": "MotorTag"})}
    bad = blob.replace("Ω".encode(), b"mm", 1).replace(b"M-004", b"OTHER-UNKNOWN", 1)
    report = good(send(client, "preview", bad, **fields))
    invalid = {r["line"]: r["errors"] for r in report["rows"] if r["errors"]}
    assert invalid[2][0]["field"] == "单位" and "Ω" in invalid[2][0]["reason"]
    assert invalid[5][0]["field"] == "对象编号" and "不存在" in invalid[5][0]["reason"]
    download = send(client, "errors", bad, **fields)
    assert download.status_code == 200
    errors = list(csv.reader(io.StringIO(download.content.decode("utf-8-sig"))))
    assert [r[0] for r in errors[1:]] == ["2", "5"]
    assert send(client, "confirm", bad, token="invalid", **fields).status_code == 409
    assert row_counts(db, run) == before
    preview = good(send(client, "preview", blob, **fields))
    assert preview["created"] == 2 and not preview["errors"], preview
    batch = good(send(client, "confirm", blob, token=preview["token"], **fields))
    assert len(batch["records"]) == 2
    for record in batch["records"]:
        files = good(client.get(f"/api/inspections/{record['id']}/files"))
        assert [f["id"] for f in files] == [batch["file_id"]]
    assert batch["id"] in [b["id"] for b in good(client.get("/api/imports"))["items"]]


def test_archive_and_read_only(client, login):
    data = b"%PDF-1.4\n% trial\n%%EOF"
    fields = dict(code="S-001", date="2025-03-01", type="历史来料检验", source="柜号-" + uuid4().hex)
    archive = good(send(client, "archive", data, "影印件.pdf", **fields))
    duplicate = good(send(client, "archive", data, "影印件.pdf", **fields))
    assert duplicate["duplicate"] and duplicate["id"] == archive["id"]
    record = good(client.get(f"/api/inspections/{archive['id']}"))
    assert (record["status"], record["result"], record["release"]) == ("仅归档", "待补录", "未放行")
    assert record["details"]["来源"] == fields["source"] and not record["readings"]
    login("engineer")
    assert send(client, "archive", data, "影印件.pdf", **fields).status_code == 403
    assert send(client, "preview", b"a,b").status_code == 403


def test_a08_import_timings(client):
    count = min(5000, max(1, int(os.environ.get("IMPORT_TEST_RUNS", "60"))))
    prefix = uuid4().hex
    stream = io.StringIO(newline="")
    writer = csv.writer(stream)
    writer.writerow(
        ["来源系统", "设备流水", "业务行标识", "对象编号", "检验时间", "项目代码", "实测值", "单位"]
    )
    for i in range(count):
        for code, value in (("R_UV", "0.35"), ("R_VW", "0.34")):
            writer.writerow(["A08", f"{prefix}-{i}", code, "M-002", "2026-10-18", code, value, "Ω"])
    data = stream.getvalue().encode("utf-8-sig")
    start = perf_counter()
    preview = good(send(client, "preview", data))
    middle = perf_counter()
    first = good(send(client, "confirm", data, token=preview["token"]))
    committed = perf_counter()
    second = good(send(client, "confirm", data, token=preview["token"]))
    done = perf_counter()
    assert first["created"] == count and second["created"] == 0 and second["duplicates"] == count
    print(
        f"A08 CSV | rows={2 * count} records={count} | preview={middle - start:.3f}s "
        f"confirm={committed - middle:.3f}s retry={done - committed:.3f}s"
    )


def test_a05_batch_access(client, login):
    blob = sample(client, 4).replace(b"DEMO-", uuid4().hex.encode())
    preview = good(send(client, "preview", blob))
    batch = good(send(client, "confirm", blob, token=preview["token"]))
    username = "limit_" + uuid4().hex
    good(
        client.post(
            "/api/people",
            json={
                "username": username,
                "name": "批次权限测试",
                "password": os.environ["DEMO_PASSWORD"],
                "role": "inspector",
                "scope": "WO-086",
            },
        )
    )
    login(username)
    allowed = next(item for item in batch["records"] if item["code"] == "M-002")
    assert not good(client.get(f"/api/inspections/{allowed['id']}/files"))
    assert client.get(f"/api/files/{batch['file_id']}").status_code == 403
    assert client.get(f"/api/imports/{batch['id']}").status_code == 404
    assert batch["id"] not in [b["id"] for b in good(client.get("/api/imports"))["items"]]
    assert good(send(client, "preview", blob))["errors"]


def test_master_data_and_erp(client, login):
    def erp(stage, blob, filename="ERP.csv", token=""):
        return client.post("/api/erp/" + stage, files={"file": (filename, blob)}, data={"token": token})

    prefix = uuid4().hex[:10]
    file = client.get("/api/erp/example").content
    assert not good(erp("preview", file, "ERP.xlsx"))["errors"]
    blob = client.get("/api/erp/example?format=csv").content.replace(b"ERP-", prefix.encode())
    preview = good(erp("preview", blob))
    assert preview["created"] == 7 and not preview["errors"], preview
    assert erp("confirm", blob).status_code == 409
    assert good(erp("confirm", blob, token=preview["token"]))["created"] == 7
    assert good(erp("preview", blob))["skipped"] == 7
    changed = blob.replace("试验工单".encode(), "变更工单".encode())
    assert good(erp("preview", changed))["errors"] == 1
    assert erp("confirm", changed, token=preview["token"]).status_code == 409
    catalog = good(client.get("/api/catalog", params={"kind": "工单", "q": prefix}))
    assert catalog["items"][0]["name"] == "试验工单 105"
    issues = good(client.get("/api/issues", params={"q": prefix}))
    assert issues["total"] == 1 and issues["items"][0]["code"] == prefix + "B-105"

    serial = "SN-" + prefix
    obj = good(
        client.post(
            "/api/objects",
            json={
                "code": prefix,
                "kind": "整机",
                "work_order": "WO-" + prefix,
                "customer": "受限发运客户",
                "shipped_at": "2026-12-01T12:00",
            },
        )
    )
    url = f"/api/objects/{obj['id']}/serial"
    assert client.post(url, json={"serial_no": "S-001"}).status_code == 409
    assert good(client.post(url, json={"serial_no": serial}))["code"] == prefix
    assert client.post(url, json={"serial_no": serial + "-2"}).status_code == 409
    assert client.post("/api/objects", json={"code": serial, "kind": "整机"}).status_code == 409
    assert good(client.get("/api/objects/by-code", params={"code": serial}))["id"] == obj["id"]
    login("inspector")
    hidden = good(client.get("/api/objects/by-code", params={"code": serial}))
    assert not hidden["customer"] and not hidden["shipped_at"]
    assert erp("preview", blob).status_code == 403
    assert client.post(url, json={"serial_no": serial}).status_code == 403


def test_reinspection_and_sealed_original(client, login):
    key = uuid4().hex
    header = "来源系统,设备流水,业务行标识,对象编号,检验时间,项目代码,实测值,单位,原检验单号,复检原因\n"
    row = f"加工,{key},1,S-001,2026-12-01,DIA_DE,70.001,mm,,\n"
    original = (header + row).encode()
    p = good(send(client, "preview", original))
    record = good(send(client, "confirm", original, token=p["token"]))["records"][0]
    base = "/api/inspections/" + str(record["id"])
    good(client.post(base + "/submit", json={}))
    login("supervisor")
    good(client.post(base + "/approve", json={}))
    assert good(send(client, "preview", original))["duplicates"] == 1
    recheck = f"加工,{key}-R,1,S-001,2026-12-02,DIA_DE,70.002,mm,{record['no']},返工复检\n"
    mixed = (header + row + recheck).encode()
    assert good(send(client, "preview", mixed))["errors"]
    assert len(good(client.get(base + "/files"))) == 1
    new = (header + recheck).encode()
    p = good(send(client, "preview", new))
    next_id = good(send(client, "confirm", new, token=p["token"]))["records"][0]["id"]
    revised = good(client.get("/api/inspections/" + str(next_id)))
    assert revised["parent_id"] == record["id"] and revised["reason"] == "返工复检"
