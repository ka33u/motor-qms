"""Synthetic precision limits used only by the isolated acceptance suite."""

import csv
import io
from uuid import uuid4

from server.core import one
from server.inspection import export_rows


def ok(response):
    assert response.is_success, response.text
    return response.json()


def publish(client, kind, repeat=1, **attrs):
    process = "虚构测试" + uuid4().hex[:9]
    draft = ok(
        client.post(
            "/api/templates",
            json={
                "kind": kind,
                "name": process,
                "process": process,
                "effective": "2000-01-01",
                "items": [
                    dict(
                        code="T",
                        name="模拟直径",
                        type="number",
                        unit="mm",
                        precision=3,
                        repeat=repeat,
                        min="0",
                        max="1.000",
                        **attrs,
                    )
                ],
            },
        )
    )
    return ok(client.post(f"/api/templates/{draft['id']}/publish"))


def test_a01_samples_decimal_and_missing(client, db):
    t = publish(client, "轴承", repeat=2)
    readings = [
        dict(
            item_code="T",
            raw=value,
            sample=str(n // 2 + 1),
            point=("X", "Y")[n % 2],
            unit="mm",
            instrument="TEST-A01",
            condition="工况 A",
            converted="0" if not n else "",
            basis="测试换算" if not n else "",
        )
        for n, value in enumerate([0, "1.000", "-0.001", "1.001", "未测", "0.5"])
    ]
    data = dict(
        code="B-1208", template_id=t["id"], process=t["process"], details={"抽样数": 3}, readings=readings
    )
    sheet = ok(client.post("/api/inspections", json=data))
    path = f"/api/inspections/{sheet['id']}"
    saved = ok(client.get(path))
    assert len({r["id"] for r in saved["readings"]}) == 6
    assert [r["result"] for r in saved["readings"]] == ["合格", "合格", "不合格", "不合格", "未测", "合格"]
    assert saved["readings"][0]["value"] == "0" and saved["readings"][0]["converted"] == "0"
    assert client.post(path + "/submit").status_code == 422
    # A reported value one decimal place finer than the display must not round to an acceptance.
    data["readings"][4]["raw"] = "1.0001"
    changed = ok(client.put(path, json=data))
    assert changed["readings"][4]["result"] == "不合格"
    assert ok(client.post(path + "/submit"))["result"] == "不合格"
    query = dict(
        process=t["process"],
        item="模拟直径",
        instrument="TEST-A01",
        min="0",
        max="1",
        condition="工况 A",
        page=1,
        size=1,
    )
    result = ok(client.get("/api/readings", params=query))
    assert result["total"] == 3 and len(result["items"]) == 1
    assert ok(client.get("/api/inspections", params=query))["total"] == 1
    admin = one(db, "SELECT id,role,scope FROM users WHERE username='admin'")
    assert len(list(export_rows(db, admin, query))) == result["total"]


def test_a02_revision_workflow_and_reinspection(client, login):
    login("supervisor")
    v1 = publish(client, "转轴", min_inclusive=False, max_inclusive=False)
    login("inspector")
    data = dict(
        code="S-001",
        process=v1["process"],
        template_id=v1["id"],
        readings=[dict(item_code="T", raw="1.000", unit="mm")],
    )
    first = ok(client.post("/api/inspections", json=data))
    p = f"/api/inspections/{first['id']}"
    assert first["result"] == "不合格"
    assert ok(client.post(p + "/submit"))["status"] == "待复核"
    assert client.post(p + "/approve").status_code == 403
    login("supervisor")
    assert client.post(p + "/approve", json={"release": "已放行"}).status_code == 422
    assert (
        ok(client.post(p + "/approve", json={"release": "拒收", "reason": "虚构不合格"}))["status"]
        == "已审核"
    )
    assert client.put(f"/api/templates/{v1['id']}", json=v1).status_code == 409
    draft = ok(client.post(f"/api/templates/{v1['id']}/copy"))
    draft["items"][0]["max"] = "1.500"
    draft["items"][0]["max_inclusive"] = True
    ok(client.put(f"/api/templates/{draft['id']}", json=draft))
    v2 = ok(client.post(f"/api/templates/{draft['id']}/publish"))
    assert v2["version"] == 2
    login("inspector")
    assert client.put(p, json=data).status_code == 409
    assert client.post(p + "/correct", json={"reason": "越权"}).status_code == 403
    assert client.post("/api/inspections", json=data).status_code == 409
    data.update(parent_id=first["id"], reason="测试返工", template_id=v2["id"])
    data["readings"][0]["raw"] = "0.999"
    second = ok(client.post("/api/inspections", json=data))
    p2 = f"/api/inspections/{second['id']}"
    assert ok(client.post(p2 + "/submit"))["result"] == "合格"
    login("supervisor")
    assert ok(client.post(p2 + "/approve", json={"release": "已放行"}))["release"] == "已放行"
    old = ok(client.get(p))
    assert old["snapshot"]["items"][0]["max"] == "1.000"
    assert old["result"] == "不合格" and old["release"] == "拒收"
    assert old["linked"][0]["id"] == second["id"]
    assert second["parent_id"] == first["id"] and second["reason"] == "测试返工"


def test_template_conflict_and_unknown_rule(client, login):
    t = publish(client, "转轴")
    t["items"][0].update(min=None, max=None, attachment=True)
    draft = ok(client.post("/api/templates", json=t))
    other = ok(client.post(f"/api/templates/{draft['id']}/publish"))
    login("inspector")
    matching = ok(client.get("/api/templates/match", params=dict(code="S-002", process=t["process"])))
    assert len(matching) == 2
    data = dict(code="S-002", process=t["process"], readings=[dict(item_code="T", raw="0.500")])
    assert client.post("/api/inspections", json=data).status_code == 409
    sheet = ok(client.post("/api/inspections", json={**data, "template_id": other["id"]}))
    path = f"/api/inspections/{sheet['id']}"
    assert sheet["result"] == "待判定"
    assert client.post(path + "/submit").status_code == 422
    ok(client.post(path + "/files", files={"file": ("proof.csv", b"column\nvalue\n", "text/csv")}))
    ok(client.post(path + "/submit"))
    login("supervisor")
    assert client.post(path + "/approve", json={"release": "已放行"}).status_code == 422
    assert ok(client.post(path + "/approve"))["release"] == "未放行"
    assert client.post(path + "/correct").status_code == 422
    assert ok(client.post(path + "/correct", json={"reason": "待修正"}))["status"] == "已退回"
    assert ok(client.post(path + "/void", json={"reason": "确认作废"}))["status"] == "已作废"


def test_return_and_correct_preserve_measurers_and_audit(client, login, db):
    t = publish(client, "转轴", repeat=2)
    login("inspector")
    data = dict(
        code="S-002",
        process=t["process"],
        template_id=t["id"],
        readings=[dict(item_code="T", raw=n, point=axis) for n, axis in (("0.1", "X"), ("0.2", "Y"))],
    )
    first = ok(client.post("/api/inspections", json=data))
    p = f"/api/inspections/{first['id']}"
    ok(client.post(p + "/submit"))
    login("supervisor")
    assert client.post(p + "/return").status_code == 422
    returned = ok(client.post(p + "/return", json={"reason": "补充实测值"}))
    assert client.put(p, json=first).status_code == 409
    assert client.put(p, json=returned).status_code == 422
    returned["readings"][0].update(raw="0.3", measured_by=-1)
    returned["readings"][1].update(measured_by=-1)
    corrected = ok(client.put(p, json={**returned, "reason": "核对原始读数"}))
    assert corrected["readings"][0]["measured_by"] == returned["reviewer_id"]
    assert corrected["readings"][1]["measured_by"] == first["inspector_id"]
    log = one(
        db,
        """SELECT before_data,after_data FROM audit_log WHERE target=:no AND action='修订检验'""",
        no=first["no"],
    )
    assert log["before_data"]["readings"][0]["raw"] == "0.1"
    assert log["after_data"]["readings"][0]["raw"] == "0.3"
    assert log["after_data"]["修改原因"] == "核对原始读数"


def test_source_requirements_frozen_on_sheet_and_export(client, login, db):
    process = "空表测试" + uuid4().hex[:9]
    source = dict(
        requirement="虚构示例，直径 0.10 ± 0.01 mm\n原表文本仅供参考",
        control_class="A",
        source_ref="HD/JL-ZL-02 · 模拟件 · B42 · 序号 36",
        source_sha256="1a2B" * 16,
    )
    item = dict(code="SRC", name="模拟直径", type="number", unit="mm")
    template = dict(kind="转轴", name=process, process=process, items=[{**item, **source}])
    draft = ok(client.post("/api/templates", json=template))
    path = f"/api/templates/{draft['id']}"
    # An edit from a pre-mapping client must not erase the source metadata.
    edited = ok(client.put(path, json={"items": [{**item, "precision": 3}]}))
    for record in (draft, edited):
        assert source.items() <= record["items"][0].items()
    ok(client.post(path + "/publish"))

    login("inspector")
    details = {
        "检查水平": "试验级别",
        "送货数量": 10,
        "质量水平 A类": "0",
        "质量水平 B类": "测试乙",
        "质量水平 C类": "测试丙",
    }
    data = dict(
        code="S-001",
        process=process,
        template_id=draft["id"],
        details=details,
        readings=[dict(item_code="SRC", raw=v, point=p) for p, v in (("X", "0.10"), ("Y", "2.00"))],
    )
    sheet = ok(client.post("/api/inspections", json=data))
    doc = f"/api/inspections/{sheet['id']}"
    assert sheet["details"] == details
    assert sheet["result"] == "待判定" and sheet["release"] == "未放行"
    assert all(r["result"] == "待判定" for r in sheet["readings"])
    ok(client.post(doc + "/submit"))
    login("supervisor")
    assert client.post(doc + "/approve", json={"release": "已放行"}).status_code == 422
    ok(client.post(doc + "/approve"))

    copy = ok(client.post(path + "/copy"))
    assert source.items() <= copy["items"][0].items()
    copy["items"][0].update(requirement="新要求", control_class="C", source_ref="", source_sha256="")
    next_path = f"/api/templates/{copy['id']}"
    changed = ok(client.put(next_path, json=copy))
    assert changed["items"][0]["source_ref"] == ""
    ok(client.post(next_path + "/publish"))
    frozen = ok(client.get(doc))
    assert source.items() <= frozen["snapshot"]["items"][0].items()
    assert all(source.items() <= r.items() for r in frozen["readings"])
    criteria = one(
        db,
        "SELECT criteria FROM inspection_items WHERE inspection_id=:id AND item_code='SRC'",
        id=sheet["id"],
    )["criteria"]
    assert source.items() <= criteria.items()
    assert criteria["min"] is None and criteria["max"] is None

    filters = dict(
        process=process, size=1, control_class="A", source_ref="模拟件 · B42", inspection_level="试验"
    )
    assert ok(client.get("/api/readings", params={**filters, "control_class": "B"}))["total"] == 0
    assert ok(client.get("/api/inspections", params=filters))["total"] == 1
    page = ok(client.get("/api/readings", params=filters))
    assert page["total"] == 2 and source.items() <= page["items"][0].items()
    job = ok(client.post("/api/exports", json=filters))
    download = client.get(f"/api/exports/{job['id']}/download")
    assert download.is_success
    rows = list(csv.DictReader(io.StringIO(download.content.decode("utf-8-sig"))))
    assert len(rows) == 2
    for row in rows:
        assert {k: row[k] for k in details} == {k: str(v) for k, v in details.items()}
        assert row["原表要求"] == source["requirement"]
        assert row["控制级别"] == source["control_class"]
        assert row["来源单元格"] == source["source_ref"]
        assert row["原表 SHA-256"] == source["source_sha256"]


def test_source_fields_validation_and_compatibility(client):
    item = dict(code="SRC", name="模拟项目", type="text")
    data = dict(kind="转轴", name="来源校验", items=[item])
    old = ok(client.post("/api/templates", json=data))
    assert old["items"][0]["control_class"] == old["items"][0]["source_sha256"] == ""
    path = f"/api/templates/{old['id']}"
    valid = dict(requirement="甲" * 2000, source_ref="乙" * 250, source_sha256="a" * 64, control_class="B")
    boundary = ok(client.put(path, json={"items": [{**item, **valid}]}))
    assert valid.items() <= boundary["items"][0].items()
    for bad in (
        {"requirement": "甲" * 2001},
        {"source_ref": "乙" * 251},
        {"control_class": "D"},
        {"source_sha256": "g" * 64},
        {"source_sha256": "1" * 63},
        {"source_sha256": "1" * 65},
        {"requirement": ["文字"]},
    ):
        assert client.put(path, json={"items": [{**item, **bad}]}).status_code == 422
