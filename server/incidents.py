"""Daily quality reports. Inspection conclusions and release decisions stay independent."""

import csv
import hashlib
import io
import json
from datetime import date, datetime, time, timedelta
from typing import Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import text

from .admin import cell
from .core import audit, check_scope, current_user, execute, get_db, get_object, one, require, rows
from .files import LIMIT, PREVIEW, scope_sql, store_file

router = APIRouter(prefix="/incidents", tags=["每日异常"])
DB, USER = Depends(get_db), Depends(current_user)
TZ = ZoneInfo("Asia/Shanghai")
WRITERS = ("inspector", "assembler", "supervisor")
Category = Literal["来料", "加工", "装配", "试验", "设备", "工艺", "其他"]
Severity = Literal["一般", "严重", "紧急"]
Status = Literal["待处理", "处理中", "待复核", "已关闭", "已作废"]
Action = Literal["claim", "assign", "resolve", "return", "close", "void"]
TOTAL_LIMIT = min(20 * 1024 * 1024, LIMIT)


class Report(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid", allow_inf_nan=False)
    title: str = Field(min_length=1, max_length=100)
    description: str = Field(min_length=1, max_length=3000)
    category: Category = "其他"
    severity: Severity = "一般"
    occurred_at: datetime | None = None
    location: str = Field("", max_length=120)
    code: str = Field("", max_length=200)
    work_order: str = Field("", max_length=128)
    inspection_id: int | None = Field(None, gt=0, strict=True)
    quantity: int | None = Field(None, ge=0, le=2147483647, strict=True)
    containment: str = Field("", max_length=2000)
    client_request_id: UUID | None = None


class Change(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    version: int = Field(ge=1, strict=True)
    note: str = Field("", max_length=2000)
    assignee_id: int | None = Field(None, gt=0, strict=True)


class Filters(BaseModel):
    q: str = Field("", max_length=128)
    code: str = Field("", max_length=200)
    inspection_id: int | None = Field(None, gt=0)
    status: Status | None = None
    severity: Severity | None = None
    category: Category | None = None
    mine: bool = False
    assigned: bool = False
    pending: bool = False
    start: date | None = None
    end: date | None = None
    order: Literal["asc", "desc"] = "desc"
    sort: Literal["occurred_at", "updated_at", "created_at"] = "occurred_at"


# Check both the report's fixed scope and the linked object's current scope.
ACCESS = "(:scope='' OR (d.work_order=:scope AND (d.object_id IS NULL OR o.work_order=:scope)))"
BASE = """ FROM incidents d LEFT JOIN objects o ON o.id=d.object_id """
SOURCE = (
    BASE
    + """
    LEFT JOIN inspections s ON s.id=d.inspection_id
    JOIN users r ON r.id=d.reporter_id LEFT JOIN users a ON a.id=d.assignee_id
    WHERE """
    + ACCESS
)
FIELDS = """d.id,d.no,d.title,d.category,d.severity,d.occurred_at,d.created_at,d.updated_at,d.closed_at,
           d.location,d.quantity,d.status,d.version,d.work_order,d.object_id,d.inspection_id,d.assignee_id,
           d.reporter_id,r.name reporter,a.name assignee,s.no inspection_no,o.code,o.serial_no,o.model"""
DETAIL = FIELDS + ",d.description,d.containment,d.resolution"
ACTIVE = "d.status IN ('待处理','处理中','待复核')"


def _record(db, user, i, lock=False):
    record = one(
        db,
        "SELECT " + DETAIL + SOURCE + " AND d.id=:i" + (" FOR UPDATE OF d" if lock else ""),
        scope=user["scope"],
        i=i,
    )
    if not record:
        raise HTTPException(404, "异常单不存在或不在当前授权范围内")
    return record


def _detail(db, user, i):
    item = _record(db, user, i)
    item["events"] = rows(
        db,
        """SELECT e.version,e.action,e.note,e.from_status,e.to_status,e.created_at,
                 e.actor_id,u.name actor,a.name assignee
                 FROM incident_events e JOIN users u ON u.id=e.actor_id LEFT JOIN users a ON a.id=e.assignee_id
                 WHERE e.incident_id=:i ORDER BY e.version""",
        i=i,
    )
    files = rows(
        db,
        """SELECT f.id,f.name,f.size,f.mime,f.created_at,f.sha256,u.name uploader
                FROM incident_files l JOIN files f ON f.id=l.file_id JOIN users u ON f.created_by=u.id
                WHERE l.incident_id=:i"""
        + scope_sql
        + " ORDER BY f.id",
        i=i,
        scope=user["scope"],
    )
    item["files"] = [{**f, "previewable": f["mime"] in PREVIEW} for f in files]
    return item


def _event(db, user, old, item, label, note):
    execute(
        db,
        """INSERT INTO incident_events(incident_id,version,actor_id,action,note,from_status,to_status,assignee_id)
                  VALUES(:i,:v,:u,:action,:note,:prev,:next,:a)""",
        i=item["id"],
        v=item["version"],
        u=user["id"],
        action=label,
        note=note,
        prev=old["status"] if old else "",
        next=item["status"],
        a=item["assignee_id"],
    )
    audit(db, user, label, item["no"], old, {**item, "操作说明": note})


def _association(db, user, body):
    obj = get_object(db, user, body.code) if body.code else None
    if body.inspection_id:
        linked = one(
            db,
            """SELECT o.id,o.work_order FROM inspections s JOIN objects o ON o.id=s.object_id
                          WHERE s.id=:i""",
            i=body.inspection_id,
        )
        if not linked:
            raise HTTPException(404, "关联的检验单不存在")
        check_scope(user, linked["work_order"])
        if obj and obj["id"] != linked["id"]:
            raise HTTPException(422, "对象与关联的检验单不一致")
        obj = linked
    if obj:
        if body.work_order and body.work_order != obj["work_order"]:
            raise HTTPException(422, "工单与关联对象不一致")
        return obj["id"], obj["work_order"]
    order = body.work_order or user["scope"]
    check_scope(user, order)
    if order and not one(
        db,
        """SELECT 1 FROM objects WHERE work_order=:w
                   UNION ALL SELECT 1 FROM catalog WHERE kind='工单' AND code=:w""",
        w=order,
    ):
        raise HTTPException(422, "工单未建档，请先核对工单编号")
    return None, order


def _submit(db, user, body, uploads):
    require(user, *WRITERS)
    now = datetime.now(TZ)
    occurred = body.occurred_at or now
    occurred = occurred.astimezone(TZ) if occurred.tzinfo else occurred.replace(tzinfo=TZ)
    if occurred > now:
        raise HTTPException(422, "发生时间不能晚于当前时间")
    if len(uploads) > 4:
        raise HTTPException(422, "每张异常单最多上传 4 份原件")
    parts = []
    left = TOTAL_LIMIT
    for file in uploads:
        content = file.file.read(left + 1)
        left -= len(content)
        if left < 0:
            raise HTTPException(413, f"附件合计不得超过 {TOTAL_LIMIT // 1048576} MB")
        parts.append((file.filename, content))
    request_id = body.client_request_id
    digest = None
    if request_id:
        # Cover names, bytes and order as well as user-entered fields. Omitted time stays omitted on retry.
        original = [body.model_dump(mode="json"), [(n, hashlib.sha256(b).hexdigest()) for n, b in parts]]
        digest = hashlib.sha256(json.dumps(original, sort_keys=True).encode()).hexdigest()
        key = dict(uid=user["id"], rid=request_id)
        execute(
            db,
            "SELECT pg_advisory_xact_lock(hashtextextended(:key,7))",
            key=f"incident/{user['id']}/{request_id}",
        )
        earlier = one(
            db,
            "SELECT id,request_sha256 FROM incidents WHERE reporter_id=:uid AND client_request_id=:rid",
            **key,
        )
        if earlier:
            prior = _detail(db, user, earlier["id"])
            if earlier["request_sha256"] != digest:
                raise HTTPException(409, "此请求已生成异常单 " + prior["no"] + "，请核对原单，勿重复提交")
            return {**prior, "replayed": True}
    oid, order = _association(db, user, body)
    i = one(
        db,
        """INSERT INTO incidents(title,description,category,severity,occurred_at,location,quantity,containment,
                    work_order,object_id,inspection_id,reporter_id,client_request_id,request_sha256)
                VALUES(:title,:description,:category,:severity,:at,:location,:quantity,:containment,
                       :wo,:oid,:inspection_id,:uid,:rid,:digest) RETURNING id""",
        **body.model_dump(exclude={"code", "work_order", "occurred_at", "client_request_id"}),
        at=occurred,
        wo=order,
        oid=oid,
        uid=user["id"],
        rid=request_id,
        digest=digest,
    )["id"]
    for name, data in parts:
        fid = store_file(db, user, name, data)
        execute(db, "INSERT INTO incident_files(incident_id,file_id) VALUES (:i,:f)", i=i, f=fid)
    item = _record(db, user, i)
    _event(db, user, None, item, "提交异常", body.containment)
    return {**_detail(db, user, i), "replayed": False}


@router.post("")
def create(body: Report, db=DB, user=USER):
    """无附件时可直接发送异常 JSON。"""
    return _submit(db, user, body, [])


@router.post("/report")
def report(data: str = Form(...), files: list[UploadFile] | None = File(None), db=DB, user=USER):
    """data 为异常单 JSON，files 为可重复的附件字段。异常和原件同时保存。"""
    require(user, *WRITERS)
    try:
        body = Report.model_validate_json(data)
    except ValidationError as exc:
        labels = {
            "description": "异常描述",
            "title": "标题",
            "category": "分类",
            "severity": "等级",
            "quantity": "影响数量",
            "occurred_at": "发生时间",
            "work_order": "工单",
            "location": "位置",
            "containment": "临时措施",
            "inspection_id": "关联检验单",
            "code": "对象编号",
            "client_request_id": "请求编号",
        }
        field = next(iter(exc.errors()[0]["loc"]), None)
        raise HTTPException(422, "请检查" + labels.get(field, "异常单字段") + "的内容和格式") from exc
    return _submit(db, user, body, files or [])


def stats(db, user):
    today = datetime.now(TZ).date()
    start = datetime.combine(today, time.min, TZ)
    data = one(
        db,
        """SELECT count(*) FILTER (WHERE d.occurred_at>=:start AND d.occurred_at<:end) today,
              count(*) FILTER (WHERE """
        + ACTIVE
        + """) pending,
              count(*) FILTER (WHERE d.status='处理中' AND d.assignee_id=:uid) assigned,
              count(*) FILTER (WHERE d.status='待复核') review,
              count(*) FILTER (WHERE d.severity='紧急' AND """
        + ACTIVE
        + """) urgent"""
        + BASE
        + " WHERE "
        + ACCESS,
        start=start,
        end=start + timedelta(days=1),
        uid=user["id"],
        scope=user["scope"],
    )
    return {**data, "date": today}


@router.get("/summary")
def summary(db=DB, user=USER):
    return stats(db, user)


def _query(filters, user):
    where = SOURCE
    params = {"scope": user["scope"]}
    if filters.start and filters.end and filters.start > filters.end:
        raise HTTPException(422, "开始日期不能晚于结束日期")
    if filters.start:
        where += " AND d.occurred_at>=:start"
        params["start"] = datetime.combine(filters.start, time.min, TZ)
    if filters.end and filters.end < date.max:
        where += " AND d.occurred_at<:end"
        params["end"] = datetime.combine(filters.end + timedelta(days=1), time.min, TZ)
    if filters.pending:
        where += " AND " + ACTIVE
    if filters.assigned:
        where += " AND d.assignee_id=:uid AND d.status='处理中'"
        params["uid"] = user["id"]
    if filters.mine:
        where += " AND d.reporter_id=:uid"
        params["uid"] = user["id"]
    if filters.q.strip():
        where += """ AND strpos(lower(concat_ws(' ',d.no,d.title,d.description,d.location,d.work_order,o.code,
                  o.serial_no,s.no,r.name,r.username,a.name,a.username)),lower(:q))>0"""
        params["q"] = filters.q.strip()
    if filters.code.strip():
        where += " AND (o.code=:code OR o.serial_no=:code)"
        params["code"] = filters.code.strip()
    for name in ("category", "severity", "status", "inspection_id"):
        if getattr(filters, name) is not None:
            where += f" AND d.{name}=:{name}"
            params[name] = getattr(filters, name)
    direction = "ASC" if filters.order == "asc" else "DESC"
    sort = f" ORDER BY d.{filters.sort} {direction}, d.id {direction}"
    return where, sort, params


@router.get("")
def listing(
    filters: Filters = Depends(),
    page: int = Query(1, ge=1, le=10000000),
    size: int = Query(15, ge=1, le=100),
    db=DB,
    user=USER,
):
    where, sort, params = _query(filters, user)
    total = one(db, "SELECT count(*) total" + where, **params)["total"]
    items = rows(
        db,
        "SELECT " + FIELDS + where + sort + " LIMIT :n OFFSET :skip",
        n=size,
        skip=(page - 1) * size,
        **params,
    )
    return {"items": items, "total": total, "page": page, "size": size}


@router.get("/export")
def export(filters: Filters = Depends(), db=DB, user=USER):
    require(user, "engineer", "supervisor")
    where, sort, params = _query(filters, user)
    labels = {
        "no": "异常单号",
        "title": "标题",
        "description": "异常描述",
        "category": "分类",
        "severity": "等级",
        "occurred_at": "发生时间",
        "location": "发生位置",
        "work_order": "工单",
        "code": "对象编号",
        "serial_no": "出厂编号",
        "inspection_no": "检验单号",
        "quantity": "影响数量",
        "containment": "临时措施",
        "status": "状态",
        "reporter": "提交人",
        "assignee": "负责人",
        "resolution": "处理结果",
        "created_at": "提交时间",
        "updated_at": "更新时间",
        "closed_at": "关闭或作废时间",
    }
    cursor = db.execute(text("SELECT " + DETAIL + where + sort).execution_options(yield_per=500), params)
    audit(db, user, "导出每日异常", "异常清单", after=filters.model_dump(exclude_none=True))

    def stream():
        with cursor, io.StringIO() as buffer:
            writer = csv.writer(buffer)
            writer.writerow(labels.values())
            yield buffer.getvalue().encode("utf-8-sig")
            for batch in cursor.mappings().partitions(500):
                buffer.seek(0)
                buffer.truncate()
                for row in batch:
                    writer.writerow(
                        [
                            cell(
                                v.astimezone(TZ).isoformat(" ", timespec="seconds")
                                if isinstance(v, datetime)
                                else v
                            )
                            for v in (row[key] for key in labels)
                        ]
                    )
                yield buffer.getvalue().encode("utf-8")

    return StreamingResponse(
        stream(),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="daily-incidents.csv"'},
    )


@router.get("/{i}")
def detail(i: int, db=DB, user=USER):
    return _detail(db, user, i)


ELIGIBLE = """ FROM users WHERE active AND role IN ('admin','supervisor','inspector','assembler')
            AND (scope='' OR scope=:wo)"""


@router.get("/{i}/assignees")
def assignees(i: int, db=DB, user=USER):
    require(user, "supervisor")
    current = _record(db, user, i)
    return rows(db, "SELECT id,name,role,username" + ELIGIBLE + " ORDER BY name,id", wo=current["work_order"])


@router.post("/{i}/{action}")
def transition(i: int, action: Action, body: Change, db=DB, user=USER):
    require(user, *WRITERS)
    if action in ("assign", "close", "return", "void"):
        require(user, "supervisor")
    old = _record(db, user, i, True)
    if body.version != old["version"]:
        raise HTTPException(409, "异常单已更新，请刷新后重新核对")
    previous = old["status"]
    target = old["assignee_id"]
    resolution = old["resolution"]
    rules = {
        "claim": (("待处理",), "处理中", "认领异常"),
        "assign": (("待处理", "处理中"), "处理中", "指派异常" if not target else "改派异常"),
        "resolve": (("处理中",), "待复核", "提交处理结果"),
        "return": (("待复核",), "处理中", "退回处理"),
        "close": (("待复核",), "已关闭", "复核关闭"),
        "void": (("待处理", "处理中", "待复核"), "已作废", "作废异常"),
    }
    allowed, status, label = rules[action]
    if previous not in allowed:
        raise HTTPException(409, f"当前状态为{previous}，不能{label}")
    if action == "claim":
        target = user["id"]
    if action == "assign":
        if not body.assignee_id:
            raise HTTPException(422, "请选择负责人")
        if not one(
            db, "SELECT id" + ELIGIBLE + " AND id=:id FOR SHARE", wo=old["work_order"], id=body.assignee_id
        ):
            raise HTTPException(422, "负责人不可用或无该工单权限")
        if target == body.assignee_id:
            raise HTTPException(422, "请选择不同的负责人")
        target = body.assignee_id
    if action == "resolve":
        if target != user["id"]:
            raise HTTPException(403, "仅当前负责人可以提交处理结果")
        resolution = body.note
    if action in ("close", "return") and target == user["id"]:
        raise HTTPException(403, "请由另一位主管复核处理结果")
    if action in ("close", "return", "void", "resolve") and not body.note:
        raise HTTPException(422, "请填写处理结果或操作意见")
    if action == "return":
        # Prior results remain in the immutable event history.
        resolution = ""
    execute(
        db,
        """UPDATE incidents SET status=:status,assignee_id=:uid,resolution=:resolution,
                 version=version+1,updated_at=clock_timestamp(),
                 closed_at=CASE WHEN :terminal THEN clock_timestamp() ELSE NULL END WHERE id=:i""",
        i=i,
        status=status,
        uid=target,
        resolution=resolution,
        terminal=status in ("已关闭", "已作废"),
    )
    current = _record(db, user, i)
    _event(db, user, old, current, label, body.note)
    return _detail(db, user, i)
