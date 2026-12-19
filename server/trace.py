import csv
import io
from datetime import date, datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import text

from .admin import cell
from .core import (
    audit,
    check_scope,
    current_user,
    execute,
    get_db,
    get_object,
    one,
    require,
    rows,
)
from .files import PREVIEW, scope_sql
from .objects import visible

router = APIRouter()
DB, USER = Depends(get_db), Depends(current_user)
TZ = ZoneInfo("Asia/Shanghai")


def local(t):
    return t.replace(tzinfo=TZ) if not t.tzinfo else t.astimezone(TZ)


class Work(BaseModel):
    motor: str
    part: str = ""
    position: str = Field(min_length=1, max_length=80)
    action: Literal["安装", "拆下", "更换"]
    time: datetime | None = None
    reason: str = ""
    current_id: int | None = None


@router.post("/assemblies")
def assemble(item: Work, db=DB, user=USER):
    require(user, "assembler", "supervisor")
    motor = get_object(db, user, item.motor)
    if motor["kind"] != "整机":
        raise HTTPException(422, "请先输入整机编号")
    pos = item.position.strip()
    if not pos:
        raise HTTPException(422, "请指定安装位置")
    at = local(item.time) if item.time else datetime.now(TZ)
    if at > datetime.now(TZ):
        raise HTTPException(422, "操作时间不能晚于当前时间")
    # All writers lock the motor first, then the incoming individual part.
    mid = motor["id"]
    one(db, "SELECT id FROM objects WHERE id=:m FOR UPDATE", m=mid)
    old = one(
        db,
        """SELECT a.*,p.work_order,p.code FROM assemblies a JOIN objects p ON p.id=a.part_id
        WHERE motor_id=:m AND position=:pos AND removed_at IS NULL FOR UPDATE OF a""",
        m=mid,
        pos=pos,
    )
    if old:
        check_scope(user, old["work_order"])
    if item.action == "安装" and old:
        raise HTTPException(409, "此位置已占用，请先核对当前装配")
    if item.action != "安装":
        if not old or old["id"] != item.current_id:
            raise HTTPException(409, "当前装配已变化，请刷新确认拆出件")
        if not item.reason.strip():
            raise HTTPException(422, "请填写拆换原因")
        if at <= old["installed_at"]:
            raise HTTPException(409, "拆出时间必须晚于装入时间")
        execute(
            db,
            "UPDATE assemblies SET removed_at=:t,removed_by=:u,removal_reason=:r WHERE id=:id",
            t=at,
            u=user["id"],
            r=item.reason,
            id=old["id"],
        )
    new = None
    if item.action != "拆下":
        part = get_object(db, user, item.part)
        if part["kind"] == "整机":
            raise HTTPException(422, "不能将整机作为部件")
        pid = part["id"]
        if old and old["part_id"] == pid:
            raise HTTPException(422, "换入件与拆出件相同")
        one(db, "SELECT id FROM objects WHERE id=:p FOR UPDATE", p=pid)
        conflict = one(
            db,
            """SELECT id FROM assemblies WHERE (removed_at IS NULL OR removed_at>:t)
            AND ((motor_id=:m AND position=:pos) OR (part_id=:p AND NOT :batch)) LIMIT 1""",
            t=at,
            m=mid,
            pos=pos,
            p=pid,
            batch=part["is_batch"],
        )
        if conflict:
            raise HTTPException(409, "该时段位置或单件已占用，请核对装配历史")
        new = one(
            db,
            """INSERT INTO assemblies(motor_id,part_id,position,installed_at,installed_by,note)
            VALUES(:m,:p,:pos,:t,:u,:r) RETURNING *""",
            m=mid,
            p=pid,
            pos=pos,
            t=at,
            u=user["id"],
            r=item.reason,
        )
    audit(
        db,
        user,
        item.action,
        motor["code"] + " / " + pos,
        old,
        {"incoming": new, "time": at, "reason": item.reason},
    )
    return {"ok": True, "item": new}


@router.get("/assemblies")
def records(
    q: str = "", page: int = Query(1, ge=1), order: str = "desc", active: bool = False, db=DB, user=USER
):
    where = """ FROM assemblies a JOIN objects m ON a.motor_id=m.id JOIN objects p ON p.id=a.part_id
        JOIN users u ON u.id=a.installed_by LEFT JOIN users v ON v.id=a.removed_by
        WHERE (:s='' OR (m.work_order=:s AND p.work_order=:s)) AND (NOT :active OR removed_at IS NULL)
        AND concat_ws(' ',m.code,m.serial_no,p.code,p.supplier_batch,a.position) ILIKE :q"""
    params = {"s": user["scope"], "active": active, "q": "%" + q.strip() + "%"}
    sort = "ASC" if order == "asc" else "DESC"
    return {
        "items": rows(
            db,
            """SELECT a.*,m.code motor,p.code part,u.name installer,v.name remover"""
            + where
            + f" ORDER BY installed_at {sort},a.id DESC LIMIT 15 OFFSET :off",
            **params,
            off=(page - 1) * 15,
        ),
        "total": one(db, "SELECT count(*) n" + where, **params)["n"],
    }


class MotorFilters(BaseModel):
    evidence: Literal["", "确认装用", "曾装后拆下", "可能涉及"] = ""
    q: str = Field(default="", max_length=128)
    start: date | None = None
    end: date | None = None
    order: Literal["asc", "desc"] = "asc"


MOTOR_FILTERS = Depends(MotorFilters)


def _resolve(db, user, code):
    number = one(
        db,
        "SELECT o.code FROM inspections i JOIN objects o ON i.object_id=o.id WHERE i.no=:no",
        no=code.strip(),
    )
    return get_object(db, user, number["code"] if number else code)


# Keep one row per assembly interval. A work-order match is only a lead when there
# is no assembly evidence for the pair, even outside the selected date range.
_LINKS = """
    FROM (
        SELECT a.motor_id,a.id AS link_id,a.position,a.installed_at,a.removed_at,
               NULL::timestamptz AS issued_at,
               CASE WHEN a.removed_at IS NULL THEN '确认装用' ELSE '曾装后拆下' END AS evidence,
               '装配记录 #'||a.id AS source
        FROM assemblies a WHERE a.part_id=:part
        UNION ALL
        SELECT o.id,NULL,'',NULL,NULL,i.issued_at,'可能涉及',i.source||' · 同工单领料'
        FROM issues i JOIN objects o ON o.work_order=i.work_order AND o.kind='整机'
        WHERE i.part_id=:part
          AND NOT EXISTS (SELECT 1 FROM assemblies a WHERE a.part_id=i.part_id AND a.motor_id=o.id)
    ) l JOIN objects m ON m.id=l.motor_id
    WHERE (:scope='' OR m.work_order=:scope)"""
_MOTOR_COLUMNS = """
    SELECT m.id,m.code,m.kind,m.serial_no,m.model,m.work_order,m.material,m.drawing,m.revision,
           m.supplier,m.supplier_batch,m.receipt,m.brand,m.spec,m.customer,m.shipped_at,
           m.is_batch,m.created_at,l.position,l.installed_at,l.removed_at,l.issued_at,l.evidence,l.source"""
_MATCH = " AND (:evidence='' OR l.evidence=:evidence)"


def _motor_sql(user, obj, filters):
    if obj["kind"] == "整机":
        raise HTTPException(422, "请使用零件或批次编号反查整机")
    if filters.start and filters.end and filters.start > filters.end:
        raise HTTPException(422, "开始日期不能晚于结束日期")
    sql = _LINKS
    params = {"part": obj["id"], "scope": user["scope"], "evidence": filters.evidence}
    if filters.q.strip():
        # A literal substring search keeps '_' and '%' in part numbers meaningful.
        sql += " AND strpos(lower(concat_ws(' ',m.code,m.serial_no,m.work_order,m.model)),lower(:q))>0"
        params["q"] = filters.q.strip()
    if filters.start:
        sql += """ AND ((l.link_id IS NULL AND l.issued_at>=:since) OR
                  (l.link_id IS NOT NULL AND (l.removed_at IS NULL OR l.removed_at>:since)))"""
        params["since"] = datetime.combine(filters.start, time.min, TZ)
    if filters.end and filters.end != date.max:
        sql += " AND coalesce(l.installed_at,l.issued_at)<:until"
        params["until"] = datetime.combine(filters.end + timedelta(days=1), time.min, TZ)
    direction = "DESC" if filters.order == "desc" else "ASC"
    order = f" ORDER BY m.code {direction},l.installed_at DESC NULLS LAST,l.link_id DESC"
    return sql, params, order


def _motor_page(db, user, obj, filters, page, size):
    sql, params, order = _motor_sql(user, obj, filters)
    # Pagination counts evidence records. Category badges count distinct machines:
    # a single motor can have two positions or both old and replacement records.
    summary = one(
        db,
        """SELECT count(*) FILTER (WHERE :evidence='' OR l.evidence=:evidence) AS total,
             count(DISTINCT m.id) AS all_motors,
             count(DISTINCT m.id) FILTER (WHERE l.evidence='确认装用') AS active,
             count(DISTINCT m.id) FILTER (WHERE l.evidence='曾装后拆下') AS removed,
             count(DISTINCT m.id) FILTER (WHERE l.evidence='可能涉及') AS possible"""
        + sql,
        **params,
    )
    counts = {
        "全部": summary["all_motors"],
        "确认装用": summary["active"],
        "曾装后拆下": summary["removed"],
        "可能涉及": summary["possible"],
    }
    query = _MOTOR_COLUMNS + sql + _MATCH + order
    if size is not None:
        query += " LIMIT :limit OFFSET :offset"
        params.update(limit=size, offset=(page - 1) * size)
    items = [visible(row, user) for row in rows(db, query, **params)]
    return {
        "items": items,
        "total": summary["total"],
        "unique": counts[filters.evidence or "全部"],
        "counts": counts,
    }


@router.get("/trace/motors")
def motor_page(
    code: str,
    filters: MotorFilters = MOTOR_FILTERS,
    page: int = Query(1, ge=1, le=100000000),
    size: int = Query(10, ge=1, le=100),
    db=DB,
    user=USER,
):
    return _motor_page(db, user, _resolve(db, user, code), filters, page, size)


@router.get("/trace/motors/export")
def motor_export(code: str, filters: MotorFilters = MOTOR_FILTERS, db=DB, user=USER):
    require(user, "supervisor", "engineer")
    obj = _resolve(db, user, code)
    sql, params, order = _motor_sql(user, obj, filters)
    columns = {
        "code": "整机编号",
        "serial_no": "出厂编号",
        "model": "机型",
        "work_order": "工单",
        "evidence": "装用状态",
        "position": "安装位置",
        "installed_at": "装入时间",
        "removed_at": "拆出时间",
        "issued_at": "领料时间",
        "source": "证据来源",
    }
    if user["role"] in ("admin", "supervisor"):
        columns.update(customer="客户", shipped_at="发运时间")
    # PostgreSQL streams the result via a server-side cursor. The response holds
    # only a small batch in memory, with no unprotected export file on disk.
    statement = text(_MOTOR_COLUMNS + sql + _MATCH + order).execution_options(yield_per=256)
    result = db.execute(statement, params)
    audit(
        db,
        user,
        "导出反查整机",
        obj["code"],
        after={
            "筛选": filters.model_dump(),
            "工单范围": user["scope"],
            "含发运字段": "customer" in columns,
        },
    )

    def stream():
        with result, io.StringIO(newline="") as buffer:
            writer = csv.writer(buffer)
            writer.writerow(["零件或批次", "供方批号", *columns.values()])
            yield buffer.getvalue().encode("utf-8-sig")
            for batch in result.mappings().partitions(256):
                buffer.seek(0)
                buffer.truncate()
                for row in batch:
                    values = [obj["code"], obj["supplier_batch"], *(row[k] for k in columns)]
                    writer.writerow(
                        [cell(local(v).isoformat(" ") if isinstance(v, datetime) else v) for v in values]
                    )
                yield buffer.getvalue().encode("utf-8")

    return StreamingResponse(
        stream(),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="motor-trace.csv"'},
    )


@router.get("/trace")
def trace(
    code: str,
    mode: Literal["current", "factory", "date"] = "current",
    at: datetime | None = None,
    page: int | None = Query(None, ge=1, le=100000000),
    size: int | None = Query(None, ge=1, le=100),
    filters: MotorFilters = MOTOR_FILTERS,
    db=DB,
    user=USER,
):
    obj = _resolve(db, user, code)
    motor_stats = None
    oid = obj["id"]
    gaps, parts, motors = [], [], []
    scope = user["scope"]
    ids = [oid]
    if obj["kind"] == "整机":
        moment = datetime.now(TZ)
        if mode == "factory":
            moment = obj["shipped_at"]
        if mode == "date":
            if not at:
                raise HTTPException(422, "请选择追溯时间")
            moment = local(at)
            if moment > datetime.now(TZ):
                raise HTTPException(422, "请选择已发生的时间")
        if not moment:
            gaps.append("缺少发运时间，无法还原出厂装配。")
        else:
            parts = rows(
                db,
                """SELECT a.*,p.code,p.kind,p.is_batch,p.material,p.supplier_batch,u.name installer
                 FROM assemblies a JOIN objects p ON p.id=a.part_id JOIN users u ON u.id=a.installed_by
                 WHERE a.motor_id=:id AND a.installed_at<=:t AND (a.removed_at IS NULL OR a.removed_at>:t)
                 AND (:s='' OR p.work_order=:s) ORDER BY a.position""",
                id=oid,
                t=moment,
                s=scope,
            )
            missing = [
                p for p in ("转轴", "驱动端", "非驱动端") if p not in [part["position"] for part in parts]
            ]
            if missing:
                gaps.append("以下位置未查到有权查看的装配证据 · " + "、".join(missing))
        ids.extend(
            r["part_id"]
            for r in rows(
                db,
                """SELECT DISTINCT part_id FROM assemblies a JOIN objects o ON o.id=part_id
                       WHERE motor_id=:id AND (:s='' OR o.work_order=:s)""",
                id=oid,
                s=scope,
            )
        )
    else:
        # Omitted paging preserves the legacy API. The UI always requests one page.
        limit = size or (10 if page else None)
        motor_stats = _motor_page(db, user, obj, filters, page or 1, limit)
        motors = motor_stats.pop("items")
        counts = motor_stats["counts"]
        if counts["可能涉及"]:
            gaps.append("可能涉及的整机仅有同工单领料记录，不能确认装用。")
        if not counts["确认装用"] and not counts["曾装后拆下"]:
            gaps.append("所查范围内未查到该件的实际安装证据。")
    timeline = rows(
        db,
        """SELECT i.id,i.no,i.status,i.result,i.release,i.inspected_at,i.template_name,o.code,o.kind,
       o.is_batch,i.parent_id,i.reason,u.name AS inspector FROM inspections i JOIN objects o ON i.object_id=o.id
       JOIN users u ON u.id=i.inspector_id WHERE i.object_id=ANY(:ids) ORDER BY i.inspected_at DESC,i.id DESC""",
        ids=ids,
    )
    by_id = {r["id"]: r for r in timeline}
    for row in timeline:
        row["files"] = []
    if by_id:
        for f in rows(
            db,
            """SELECT l.inspection_id,f.id,f.name,f.mime FROM file_links l JOIN files f ON f.id=l.file_id
            WHERE l.inspection_id=ANY(:ids)"""
            + scope_sql,
            ids=list(by_id),
            scope=scope,
        ):
            by_id[f.pop("inspection_id")]["files"].append({**f, "previewable": f["mime"] in PREVIEW})
    return {
        "object": visible(obj, user),
        "parts": parts,
        "motors": motors,
        "motor_stats": motor_stats,
        "timeline": timeline,
        "gaps": gaps,
    }
