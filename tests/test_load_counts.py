"""008: exact transactional list totals, stable pagination and scope-safe filtered counts."""

import csv
import io
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

from sqlalchemy import event
from sqlalchemy.exc import IntegrityError

from server.core import Session, execute, one, rows
from server.inspection import list_inspections


def ok(response):
    assert response.is_success, response.text[:500]
    return response.json()


def test_burst_larger_than_thread_and_database_pools(client):
    # Regress worker starvation: a request must be able to return its connection
    # even when a full wave of other authenticated requests is waiting.
    gate = Barrier(80)
    paths = ("readings", "home", "trace?code=M-001", "incidents/summary")

    def fetch(n):
        gate.wait(timeout=15)
        return ok(client.get("/api/" + paths[n % len(paths)]))

    with ThreadPoolExecutor(max_workers=gate.parties) as pool:
        results = list(pool.map(fetch, range(gate.parties)))
    assert all(r["object"]["code"] == "M-001" for r in results[2::4])
    assert all(r["total"] >= len(r["items"]) > 0 for r in results[0::4])


def test_commit_failure_does_not_return_success(client, db):
    code = "COMMIT-" + uuid4().hex

    def reject(session):
        if one(session, "SELECT id FROM objects WHERE code=:code", code=code):
            raise IntegrityError("模拟提交失败", {}, ValueError("未提交"))

    event.listen(Session, "before_commit", reject)
    try:
        response = client.post("/api/objects", json={"code": code, "kind": "整机"})
        assert response.status_code == 409
    finally:
        event.remove(Session, "before_commit", reject)
    assert one(db, "SELECT id FROM objects WHERE code=:code", code=code) is None


def totals(db):
    """Compare signed bucket sums and base-table counts in the same snapshot."""
    values = one(
        db,
        """SELECT sum(inspections)::bigint doc_sum, sum(readings)::bigint reading_sum,
                  (SELECT count(*) FROM inspections) docs, (SELECT count(*) FROM readings) points
           FROM list_totals""",
    )
    actual = values["docs"], values["points"]
    assert (values["doc_sum"], values["reading_sum"]) == actual
    return actual


def test_statement_deltas_and_transaction_rollback(db):
    # Check registration only. Never truncate a shared integration database.
    registered = rows(
        db,
        """SELECT DISTINCT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
           WHERE t.tgrelid IN ('inspections'::regclass,'readings'::regclass)
             AND t.tgenabled IN ('O','A') AND pg_get_triggerdef(t.oid) LIKE '% AFTER TRUNCATE ON %'""",
    )
    assert {r["relname"] for r in registered} == {"inspections", "readings"}
    docs, points = totals(db)
    with Session() as writer:
        added = rows(
            writer,
            """INSERT INTO inspections(object_id,template_name,inspector_id)
               SELECT o.id,'隔离事务计数',u.id FROM objects o CROSS JOIN users u
               CROSS JOIN generate_series(1,3) WHERE o.code='S-001' AND u.username='admin'
               RETURNING id""",
        )
        ids = [r["id"] for r in added]
        assert len(ids) == 3
        execute(
            writer,
            """INSERT INTO inspection_items(inspection_id,item_code,item_name,criteria)
               SELECT id,'T','模拟读数','{}' FROM inspections WHERE id=ANY(CAST(:ids AS integer[]))""",
            ids=ids,
        )
        execute(
            writer,
            """INSERT INTO readings(inspection_id,item_code,raw,measured_by,measured_at,result)
               SELECT id,'T',n::text,inspector_id,now(),'待判定' FROM inspections
               CROSS JOIN generate_series(1,4) n WHERE id=ANY(CAST(:ids AS integer[]))""",
            ids=ids,
        )
        assert totals(writer) == (docs + 3, points + 12)
        assert totals(db) == (docs, points)
        # Delete only IDs returned by this uncommitted transaction.
        for table, field, expected in (
            ("readings", "inspection_id", 8),
            ("inspection_items", "inspection_id", 2),
            ("inspections", "id", 2),
        ):
            sql = f"DELETE FROM {table} WHERE {field}=ANY(CAST(:ids AS integer[]))"
            assert execute(writer, sql, ids=ids[:2]).rowcount == expected
            assert execute(writer, sql, ids=ids[:2]).rowcount == 0
        assert totals(writer) == (docs + 1, points + 4)
        writer.rollback()
    assert totals(db) == (docs, points)


def test_unfiltered_totals_include_negative_buckets():
    with Session() as db:
        docs, points = totals(db)
        # Model two backends inserting and then removing the same rows. Use only
        # fresh bucket IDs and roll back, regardless of which connections the pool reuses.
        execute(
            db,
            """INSERT INTO list_totals(bucket,inspections,readings)
               SELECT lowest - n, delta, delta * 4 FROM (SELECT min(bucket) lowest FROM list_totals) b
               CROSS JOIN (VALUES (1,3), (2,-3)) v(n,delta)""",
        )
        user = one(db, "SELECT id,role,scope FROM users WHERE username='admin'")
        assert list_inspections(db, user, {"size": 1})["total"] == docs
        assert list_inspections(db, user, {"size": 1}, detail=True)["total"] == points
        db.rollback()


def test_import_retry_and_draft_replacement(client, db):
    docs, points = totals(db)
    run = uuid4().hex
    data = (
        "来源系统,设备流水,业务行标识,对象编号,检验时间,项目代码,实测值,单位\n"
        f"计数,{run}-1,1,M-001,2025-05-02,R_UV,0.1,Ω\n"
        f"计数,{run}-1,2,M-001,2025-05-02,R_VW,0.2,Ω\n"
        f"计数,{run}-2,1,M-002,2025-05-02,R_UV,0.3,Ω\n"
    )
    files = {"file": ("分批计数.csv", data.encode("utf-8-sig"))}
    preview = ok(client.post("/api/imports/preview", files=files))
    assert preview["errors"] == 0 and totals(db) == (docs, points)
    form = {"token": preview["token"]}
    result = ok(client.post("/api/imports/confirm", files=files, data=form))
    assert result["created"] == 2 and totals(db) == (docs + 2, points + 3)
    retry = ok(client.post("/api/imports/confirm", files=files, data=form))
    assert retry["created"] == 0 and totals(db) == (docs + 2, points + 3)
    path = f"/api/inspections/{result['records'][0]['id']}"
    doc = ok(client.get(path))
    for quantity in (1, 0, 4):
        readings = [{"item_code": "R_UV", "raw": f"0.{n}", "point": str(n)} for n in range(quantity)]
        doc = ok(client.put(path, json={"updated_at": doc["updated_at"], "readings": readings}))
        assert totals(db) == (docs + 2, points + 1 + quantity)


def page(client, path, total, **params):
    data = ok(client.get("/api/" + path, params=params))
    assert data["total"] == total
    assert all(row["id"] and "matched" not in row for row in data["items"])
    return data["items"]


def test_tied_time_pages_and_full_export_order(client, db):
    # Tie at the current maximum so the unfiltered first pages exercise the fast path.
    stamp = one(db, "SELECT greatest(max(inspected_at),now()) t FROM inspections")["t"].isoformat()
    code = "COUNT-" + uuid4().hex
    ok(client.post("/api/objects", json={"code": code, "kind": "整机"}))
    docs = []
    for n in range(4):
        readings = [
            {"item_code": item, "raw": f"0.{n}{pos}", "instrument": code}
            for pos, item in enumerate(("R_UV", "R_VW", "R_WU"))
        ]
        body = {"code": code, "inspected_at": stamp, "readings": readings}
        docs.append(ok(client.post("/api/inspections", json=body)))
    sheets, points = totals(db)
    for endpoint, key, expected, total in (
        ("inspections", "id", [doc["id"] for doc in reversed(docs)], sheets),
        ("readings", "reading_id", [r["id"] for d in reversed(docs) for r in d["readings"]], points),
    ):
        params = {"sort": "inspected_at", "order": "desc", "size": 2}
        actual = []
        for number in range(1, len(expected) // 2 + 1):
            actual.extend(row[key] for row in page(client, endpoint, total, page=number, **params))
        assert actual == expected
        assert page(client, endpoint, total, page=total // 2 + 2, **params) == []
    filters = {
        "q": code,
        "item": "电阻",
        "inspector": "admin",
        "sort": "inspected_at",
        "order": "asc",
        "size": 2,
    }
    assert [r["id"] for r in page(client, "inspections", 4, **filters)] == [d["id"] for d in docs[:2]]
    paged = [r for n in range(1, 7) for r in page(client, "readings", 12, page=n, **filters)]
    assert [r["reading_id"] for r in paged] == [r["id"] for d in docs for r in d["readings"]]
    job = ok(client.post("/api/exports", json=filters))
    download = client.get(f"/api/exports/{job['id']}/download")
    assert download.is_success, download.text[:200]
    exported = csv.DictReader(io.StringIO(download.content.decode("utf-8-sig")))
    assert [(r["检验单号"], r["项目代码"], r["原始输入"]) for r in exported] == [
        (r["no"], r["item_code"], r["raw"]) for r in paged
    ]


def test_queues_without_bound_parameters_and_home(client, db):
    # These three predicates add no SQL bind variables for a full-scope user.
    queues = [
        ("待复核", "i.status='待复核'"),
        ("异常", "i.result='不合格' AND i.status<>'已作废'"),
        ("待补录", "i.status='仅归档'"),
    ]
    home = ok(client.get("/api/home"))
    for index, (queue, where) in enumerate(queues, 1):
        counts = one(
            db,
            "SELECT count(DISTINCT i.id) docs,count(r.id) points FROM inspections i "
            "LEFT JOIN readings r ON r.inspection_id=i.id WHERE " + where,
        )
        assert home["counts"][index] == counts["docs"]
        page(client, "inspections", counts["docs"], queue=queue)
        page(client, "readings", counts["points"], queue=queue)
    expected = rows(db, "SELECT id FROM inspections ORDER BY updated_at DESC,id DESC LIMIT 8")
    assert [d["id"] for d in home["recent"]] == [d["id"] for d in expected]


def test_work_order_scope_applies_to_totals_queues_and_home(client, login):
    key = uuid4().hex
    code, order = "M-" + key, "WO-" + key
    ok(client.post("/api/objects", json={"code": code, "kind": "整机", "work_order": order}))
    person = {
        "username": key,
        "name": "限定工单检验",
        "password": os.environ["DEMO_PASSWORD"],
        "role": "inspector",
        "scope": order,
    }
    ok(client.post("/api/people", json=person))
    readings = [{"item_code": "R_UV", "raw": "0.123"}, {"item_code": "HV", "raw": "不合格"}]
    fail = ok(client.post("/api/inspections", json={"code": code, "readings": readings}))
    ok(client.post(f"/api/inspections/{fail['id']}/submit"))
    archive = ok(
        client.post(
            "/api/imports/archive",
            data={"code": code, "date": "2025-01-02", "type": "报告", "source": key},
            files={"file": ("报告.csv", b"motor,value\n")},
        )
    )
    login(key)
    mine = ok(client.post("/api/inspections", json={"code": code, "readings": readings[:1]}))
    for filters, ids, points in [
        ({}, {mine["id"], archive["id"], fail["id"]}, 3),
        ({"queue": "本人草稿"}, {mine["id"]}, 1),
        ({"queue": "待复核"}, {fail["id"]}, 2),
        ({"queue": "异常"}, {fail["id"]}, 2),
        ({"queue": "待补录"}, {archive["id"]}, 0),
    ]:
        docs = page(client, "inspections", len(ids), **filters)
        assert {r["id"] for r in docs} == ids
        details = page(client, "readings", points, **filters)
        assert len(details) == points and all(r["inspection_id"] in ids for r in details)
    assert page(client, "inspections", 0, q="S-001") == []
    home = ok(client.get("/api/home"))
    assert home["counts"] == [1, 1, 1, 1]
    assert [r["id"] for r in home["recent"]] == [mine["id"], archive["id"], fail["id"]]
