import csv
import json
import logging
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field

from .core import (
    DATA,
    Session,
    audit,
    current_user,
    execute,
    get_db,
    hasher,
    one,
    require,
    rows,
)
from .inspection import _query, export_rows
from .manage import add_user

router = APIRouter()
DB, USER = Depends(get_db), Depends(current_user)


class Person(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    username: str = Field(min_length=2, max_length=60, pattern=r"^[a-zA-Z0-9._-]+$")
    name: str = Field(min_length=1, max_length=60)
    role: Literal["admin", "inspector", "supervisor", "engineer", "assembler", "service"]
    scope: str = Field(default="", max_length=128)
    active: bool = True
    password: str = Field(default="", max_length=256)


def admin(user):
    require(user)
    if user["scope"]:
        raise HTTPException(403, "仅全范围管理员可用")


@router.get("/people")
def people(q: str = "", page: int = Query(1, ge=1), order: str = "desc", db=DB, user=USER):
    admin(user)
    expr = " FROM users WHERE concat_ws(' ',username,name,scope,role) ILIKE :q"
    return paged(db, "id,username,name,role,scope,active", expr, q, page, order)


def paged(db, fields, expr, q, page, order):
    s = "asc" if order == "asc" else "desc"
    args = {"q": "%" + q.strip() + "%"}
    return dict(
        total=one(db, "SELECT count(*) n" + expr, **args)["n"],
        items=rows(
            db,
            "SELECT " + fields + expr + f" ORDER BY 1 {s} LIMIT 15 OFFSET :skip",
            skip=(page - 1) * 15,
            **args,
        ),
    )


@router.post("/people")
@router.put("/people/{uid}")
def save_person(person: Person, uid: int | None = None, db=DB, user=USER):
    admin(user)
    if person.scope and person.role == "admin":
        raise HTTPException(422, "管理员须使用全范围")
    if person.scope and not one(
        db,
        "SELECT 1 FROM objects WHERE work_order=:s UNION SELECT 1 FROM catalog WHERE kind='工单' AND code=:s",
        s=person.scope,
    ):
        raise HTTPException(422, "工单不存在")
    if (person.password or not uid) and len(person.password) < 10:
        raise HTTPException(422, "密码至少 10 位")
    if uid == user["id"] and (person.role != "admin" or not person.active):
        raise HTTPException(409, "不能停用自己或移除自己的管理员权限")
    old = None
    if uid:
        old = one(db, "SELECT id,username,name,role,scope,active FROM users WHERE id=:i FOR UPDATE", i=uid)
        if not old or old["username"] != person.username:
            raise HTTPException(409, "账号不存在或被更名")
        execute(
            db,
            "UPDATE users SET name=:n,role=:r,scope=:s,active=:a WHERE id=:i",
            n=person.name,
            r=person.role,
            s=person.scope,
            a=person.active,
            i=uid,
        )
        if person.password:
            execute(
                db, "UPDATE users SET password_hash=:p WHERE id=:i", p=hasher.hash(person.password), i=uid
            )
        if uid != user["id"] or person.password:
            execute(db, "DELETE FROM sessions WHERE user_id=:i", i=uid)
    else:
        new = add_user(db, person.username, person.name, person.role, person.password, person.scope)
        if not person.active:
            execute(db, "UPDATE users SET active=false WHERE id=:i", i=new["id"])
    audit(
        db,
        user,
        "更新账号" if uid else "创建账号",
        person.username,
        old,
        person.model_dump(exclude={"password"}),
    )
    return {"ok": True}


@router.get("/audit")
def logs(q: str = "", page: int = Query(1, ge=1), order: str = "desc", db=DB, user=USER):
    require(user, "supervisor")
    if user["scope"]:
        raise HTTPException(403, "仅全范围账号可以查阅审计日志")
    return paged(
        db,
        "a.id,a.created_at,u.username,u.name,a.action,a.target,a.before_data,a.after_data",
        " FROM audit_log a JOIN users u ON u.id=a.user_id WHERE concat_ws(' ',a.action,a.target,u.name,u.username) ILIKE :q",
        q,
        page,
        order,
    )


COLUMNS = dict(
    no="检验单号",
    code="内部码",
    serial_no="出厂编号",
    kind="对象类别",
    work_order="工单",
    model="机型",
    material="物料",
    supplier="供应商",
    supplier_batch="供方批号",
    drawing="图号",
    revision="版次",
    process="工序",
    device="设备",
    template_name="模板",
    version="模板版次",
    inspected_at="检验时间",
    inspector="检验员",
    status="单据状态",
    result="检验结论",
    release="放行状态",
    item_code="项目代码",
    item_name="检验项目",
    sample="样件",
    point="测点",
    condition="工况",
    raw="原始输入",
    unit="单位",
    value="数值",
    converted="换算值",
    basis="换算依据",
    instrument="量具编号",
    measurer="测量人",
    measured_at="测量时间",
    reading_result="读数判定",
    reading_reason="原因",
    inspection_level="检查水平",
    requirement="原表要求",
    control_class="控制级别",
    source_ref="来源单元格",
    source_sha256="原表 SHA-256",
    delivery_quantity="送货数量",
    quality_level_a="质量水平 A类",
    quality_level_b="质量水平 B类",
    quality_level_c="质量水平 C类",
)


def cell(v):
    s = str(v) if v is not None else ""
    if s.lstrip().startswith(("=", "+", "-", "@")):
        try:
            float(s)
        except ValueError:
            return "'" + s
    return s


def run_export(job, user, filters):
    try:
        with Session.begin() as db:
            execute(db, "UPDATE exports SET state='处理中' WHERE id=:i", i=job)
        folder = DATA / "exports"
        folder.mkdir(parents=True, exist_ok=True)
        count = 0
        with (
            Session.begin() as db,
            (folder / f"{job}.csv").open("w", encoding="utf-8-sig", newline="") as f,
        ):
            writer = csv.writer(f)
            writer.writerow(COLUMNS.values())
            for r in export_rows(db, user, filters):
                writer.writerow([cell(r.get(k)) for k in COLUMNS])
                count += 1
            execute(db, "UPDATE exports SET state='已完成',total=:n WHERE id=:i", i=job, n=count)
            audit(db, user, "导出读数", job, after={"条数": count, "筛选": filters})
    except Exception:
        logging.exception("export failed")
        with Session.begin() as db:
            execute(db, "UPDATE exports SET state='失败' WHERE id=:i", i=job)


@router.post("/exports")
def export(filters: dict, tasks: BackgroundTasks, user=USER):
    require(user, "engineer", "supervisor")
    _query(user, filters, True)
    with Session.begin() as db:
        job = one(
            db,
            "INSERT INTO exports(created_by,scope,filters) VALUES(:uid,:s,CAST(:f AS jsonb)) RETURNING id",
            uid=user["id"],
            s=user["scope"],
            f=json.dumps(filters),
        )
    tasks.add_task(run_export, job["id"], user, filters)
    return job


@router.get("/exports/{eid}")
def state(eid: int, db=DB, user=USER):
    require(user, "engineer", "supervisor")
    job = one(
        db,
        "SELECT id,state,total FROM exports WHERE id=:i AND created_by=:u AND scope=:s",
        i=eid,
        u=user["id"],
        s=user["scope"],
    )
    if not job:
        raise HTTPException(404, "导出任务不可用")
    return job


@router.get("/exports/{eid}/download")
def get_export(eid: int, db=DB, user=USER):
    if state(eid, db, user)["state"] != "已完成":
        raise HTTPException(409, "任务未完成")
    path = DATA / "exports" / f"{eid}.csv"
    if not path.is_file():
        raise HTTPException(410, "临时文件已过期，请重新导出")
    audit(db, user, "下载导出", eid)
    return FileResponse(path, filename=f"检验明细-{eid}.csv", media_type="text/csv")
