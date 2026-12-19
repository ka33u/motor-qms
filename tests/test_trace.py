import csv
import io
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from uuid import uuid4


def ok(r):
    assert r.status_code == 200, r.text[:500]
    return r.json()


def post(c, url, **kw):
    return ok(c.post("/api/" + url, json=kw))


def trace(c, code, **params):
    return ok(c.get("/api/trace", params=dict(code=code, **params)))


def test_a03_evidence_and_factory(client, login):
    data = trace(client, "B-1208")
    assert {(x["code"], x["evidence"]) for x in data["motors"]} == {
        ("M-001", "确认装用"),
        ("M-002", "曾装后拆下"),
        ("M-003", "可能涉及"),
    }
    assert all(x["source"] for x in data["motors"])

    def drive(**params):
        return [x["code"] for x in trace(client, "M-002", **params)["parts"] if x["position"] == "驱动端"]

    assert drive() == ["B-1211"]
    assert drive(mode="factory") == ["B-1208"]
    assert drive(mode="date", at=data["motors"][0]["installed_at"]) == ["B-1208"]
    assert trace(client, "M-003", mode="factory")["gaps"]
    assert trace(client, "F-55-002")["object"]["customer"]
    login("engineer")
    assert not trace(client, "M-002")["object"]["customer"]
    assert (
        client.post(
            "/api/assemblies", json=dict(action="安装", position="转轴", motor="M-003", part="S-003")
        ).status_code
        == 403
    )


def test_concurrent_bind_replace_remove(client):
    key = uuid4().hex[:10]
    m, n, s, b = [k + key for k in "MNSB"]
    for code, kind in [(m, "整机"), (n, "整机"), (s, "转轴"), (b, "转轴")]:
        post(client, "objects", code=code, kind=kind)
    at = datetime.now(timezone.utc) - timedelta(days=3)

    def install(motor):
        return client.post(
            "/api/assemblies",
            json=dict(action="安装", position="转轴", motor=motor, part=s, time=at.isoformat()),
        )

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(install, [m, n]))
    assert sorted(r.status_code for r in results) == [200, 409]
    motor = [m, n][next(i for i, r in enumerate(results) if r.status_code == 200)]
    original = trace(client, motor)["parts"][0]
    assert install(motor).status_code == 409
    change = dict(
        action="更换",
        motor=motor,
        part=b,
        position="转轴",
        time=(at + timedelta(days=1)).isoformat(),
        current_id=original["id"],
        reason="更换样件",
    )
    new = post(client, "assemblies", **change)["item"]
    assert client.post("/api/assemblies", json=change).status_code == 409
    assert trace(client, motor, mode="date", at=at.isoformat())["parts"][0]["code"] == s
    assert trace(client, motor)["parts"][0]["code"] == b
    post(
        client,
        "assemblies",
        action="拆下",
        motor=motor,
        position="转轴",
        current_id=new["id"],
        reason="拆机验证",
    )
    assert not trace(client, motor)["parts"]
    assert trace(client, s)["motors"][0]["evidence"] == "曾装后拆下"


def test_a05_same_name_and_retry(client, login):
    doc = post(client, "inspections", code="S-001", readings=[dict(item_code="DIA_DE", raw="0")])
    path = f"/api/inspections/{doc['id']}/files"
    assert client.post(path, files={"file": ("读数.jpg", b"invalid")}).status_code == 422
    assert ok(client.get(path)) == []
    samples = [b"raw,1", b"raw,2"]
    for data in samples:
        ok(client.post(path, files={"file": ("读数.csv", data)}))
    meta = ok(client.get(path))
    assert len(meta) == 2 and meta[0]["id"] != meta[1]["id"]
    for row, data in zip(meta, samples):
        assert row["name"] == "读数.csv"
        assert row["sha256"] == sha256(data).hexdigest()
        assert client.get("/api/files/" + str(row["id"])).content == data
        assert client.get("/api/files/" + str(row["id"]) + "?preview=true").content == data
    post(client, "logout")
    assert client.get("/api/files/" + str(meta[0]["id"])).status_code == 401
    login("service")
    assert client.post(path, files={"file": ("读数.csv", samples[0])}).status_code == 403


def test_a05_concurrent_retries_keep_one_original(client):
    doc = post(client, "inspections", code="S-001", readings=[dict(item_code="DIA_DE", raw="0")])
    path = f"/api/inspections/{doc['id']}/files"
    key = str(uuid4())

    def upload(content):
        return client.post(path, files={"file": ("相同原名.csv", content)}, data={"upload_request_id": key})

    with ThreadPoolExecutor(3) as pool:
        result = [ok(r) for r in pool.map(upload, [b"value,0"] * 3)]
    assert len({r["id"] for r in result}) == 1
    assert sum(bool(r.get("replayed")) for r in result) == 2
    assert upload(b"value,1").status_code == 409
    assert len(ok(client.get(path))) == 1
    assert client.get("/api/files/" + str(result[0]["id"])).content == b"value,0"


def test_a06_serial_export(client, login):
    key = uuid4().hex[:12]
    m, s, b, serial = [k + "-" + key for k in "MSBF"]
    motor = post(client, "objects", code=m, kind="整机", work_order=key, model="试用型号")
    for code, kind, pos in [(s, "转轴", "转轴"), (b, "轴承", "非驱动端")]:
        post(client, "objects", code=code, kind=kind, work_order=key, is_batch=kind == "轴承")
        post(client, "assemblies", motor=m, part=code, position=pos, action="安装")
    doc = post(client, "inspections", code=m, readings=[dict(item_code="R_UV", raw="0.11")])
    fid = ok(client.post(f"/api/inspections/{doc['id']}/files", files={"file": ("报告.csv", b"0.11")}))["id"]
    post(
        client,
        "inspections",
        code=s,
        drawing="Z-055",
        revision="A",
        process="精磨",
        readings=[
            dict(
                item_code="DIA_DE",
                sample=str(i),
                point="截面A",
                condition="工况一",
                raw=str(70 + i / 1000),
                instrument=key,
            )
            for i in range(31)
        ],
    )
    post(client, f"objects/{motor['id']}/serial", serial_no=serial)
    for code in (serial, m, doc["no"]):
        r = trace(client, code)
        assert r["object"]["id"] == motor["id"]
        assert {p["code"] for p in r["parts"]} == {s, b}
        assert any(
            event["template_name"] == "整机出厂试验" and event["files"][0]["id"] == fid
            for event in r["timeline"]
        )
    filters = dict(
        drawing="Z-055",
        revision="A",
        item="驱动端轴承挡直径",
        instrument=key,
        process="精磨",
        point="截面A",
        condition="工况一",
        min="70.001",
        max="70.027",
        size=5,
    )
    first = ok(client.get("/api/readings", params=filters))
    assert first["total"] == 27 and len(first["items"]) == 5
    job = post(client, "exports", **filters)
    path = "/api/exports/" + str(job["id"])
    assert ok(client.get(path))["total"] == 27
    export = client.get(path + "/download")
    values = list(csv.DictReader(io.StringIO(export.content.decode("utf-8-sig"))))
    all_rows = ok(client.get("/api/readings", params={**filters, "size": 100}))["items"]
    assert [(r["样件"], r["数值"]) for r in values] == [(r["sample"], r["value"]) for r in all_rows]
    login("engineer")
    assert client.get(path + "/download").status_code == 404
    login("inspector")
    assert client.post("/api/exports", json={}).status_code == 403


def test_rollback_does_not_keep_unlinked_file():
    import pytest

    from server.core import Session, one
    from server.files import storage, store_file

    with pytest.raises(RuntimeError):
        with Session.begin() as db:
            actor = one(db, "select id from users where username='admin'")
            fid = store_file(db, actor, "取消的上传.txt", b"trial upload")
            dest = storage.path(one(db, "select storage_key from files where id=:i", i=fid)["storage_key"])
            assert dest.is_file()
            raise RuntimeError("模拟导入中断")
    assert not dest.exists()
    with Session.begin() as db:
        assert not one(db, "select id from files where id=:i", i=fid)
