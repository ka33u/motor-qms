from datetime import datetime
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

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
        dict(incoming=new, time=at, reason=item.reason),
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
    params = dict(s=user["scope"], active=active, q="%" + q.strip() + "%")
    sort = "ASC" if order == "asc" else "DESC"
    return dict(
        items=rows(
            db,
            """SELECT a.*,m.code motor,p.code part,u.name installer,v.name remover"""
            + where
            + f" ORDER BY installed_at {sort},a.id DESC LIMIT 15 OFFSET :off",
            **params,
            off=(page - 1) * 15,
        ),
        total=one(db, "SELECT count(*) n" + where, **params)["n"],
    )


@router.get("/trace")
def trace(
    code: str,
    mode: Literal["current", "factory", "date"] = "current",
    at: datetime | None = None,
    db=DB,
    user=USER,
):
    number = one(
        db,
        "SELECT o.code FROM inspections i JOIN objects o ON i.object_id=o.id WHERE i.no=:no",
        no=code.strip(),
    )
    obj = get_object(db, user, number["code"] if number else code)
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
        confirmed = rows(
            db,
            """SELECT m.*,a.position,a.installed_at,a.removed_at,
           CASE WHEN a.removed_at IS NULL THEN '确认装用' ELSE '曾装后拆下' END evidence,
           '装配记录 #'||a.id AS source FROM assemblies a JOIN objects m ON m.id=a.motor_id
           WHERE a.part_id=:id AND (:s='' OR m.work_order=:s) ORDER BY a.installed_at DESC""",
            id=oid,
            s=scope,
        )
        possible = rows(
            db,
            """SELECT m.*,'' AS position,NULL AS installed_at,NULL AS removed_at,
           '可能涉及' evidence, i.source||' · 同工单领料' AS source FROM issues i JOIN objects m ON m.work_order=i.work_order
           WHERE i.part_id=:id AND m.kind='整机' AND (:s='' OR m.work_order=:s)
           AND NOT EXISTS(SELECT 1 FROM assemblies a WHERE a.part_id=i.part_id AND a.motor_id=m.id) ORDER BY m.code""",
            id=oid,
            s=scope,
        )
        motors = [visible(r, user) for r in confirmed + possible]
        if possible:
            gaps.append("可能涉及的整机仅有同工单领料记录，不能确认装用。")
        if not confirmed:
            gaps.append("未查到该件的实际安装证据。")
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
    return dict(object=visible(obj, user), parts=parts, motors=motors, timeline=timeline, gaps=gaps)
