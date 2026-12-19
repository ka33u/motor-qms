import csv
import json
import logging
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .core import (
    DATA,
    Session,
    audit,
    current_user,
    execute,
    get_db,
    hasher,
    lock_account,
    one,
    require,
    rows,
)
from .inspection import _query, export_rows
from .manage import add_user

router = APIRouter()
DB, USER = Depends(get_db), Depends(current_user)


Role = Literal["admin", "inspector", "supervisor", "engineer", "assembler", "service"]


class Person(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=2, max_length=60, pattern=r"^[a-zA-Z0-9._-]+$")
    name: str = Field(min_length=1, max_length=60)
    role: Role
    scope: str = Field(default="", max_length=128)
    active: bool = True

    @field_validator("name", "scope", "username", mode="before")
    @classmethod
    def trim(cls, value):
        return value.strip() if isinstance(value, str) else value


class NewPerson(Person):
    password: str = Field(min_length=10, max_length=256)
    must_change: bool = False


class EditPerson(Person):
    account_version: int = Field(ge=1)


class ResetPassword(BaseModel):
    password: str = Field(min_length=10, max_length=256)
    account_version: int = Field(ge=1)


def admin(user):
    require(user)
    if user["scope"]:
        raise HTTPException(403, "仅全范围管理员可用")


@router.get("/people")
def people(
    q: str = "",
    page: int = Query(1, ge=1),
    order: str = "desc",
    role: Role | None = None,
    active: bool | None = None,
    db=DB,
    user=USER,
):
    admin(user)
    expr = " FROM users u WHERE concat_ws(' ',username,name,scope,role) ILIKE :q"
    params = {}
    if role is not None:
        expr += " AND role=:role"
        params["role"] = role
    if active is not None:
        expr += " AND active=:active"
        params["active"] = active
    return paged(
        db,
        """u.id,username,name,role,scope,active,last_login_at,must_change,account_version,
                       (SELECT count(*) FROM sessions s WHERE s.user_id=u.id AND s.expires>now()) session_count""",
        expr,
        q,
        page,
        order,
        **params,
    )


def paged(db, fields, expr, q, page, order, **params):
    s = "asc" if order == "asc" else "desc"
    args = {"q": "%" + q.strip() + "%", **params}
    return dict(
        total=one(db, "SELECT count(*) n" + expr, **args)["n"],
        items=rows(
            db,
            "SELECT " + fields + expr + f" ORDER BY 1 {s} LIMIT 15 OFFSET :skip",
            skip=(page - 1) * 15,
            **args,
        ),
    )


def validate_person(db, person):
    if person.scope and person.role == "admin":
        raise HTTPException(422, "管理员须使用全范围")
    if person.scope and not one(
        db,
        "SELECT 1 FROM objects WHERE work_order=:s UNION SELECT 1 FROM catalog WHERE kind='工单' AND code=:s",
        s=person.scope,
    ):
        raise HTTPException(422, "工单不存在")


def admin_write(db, user, request):
    admin(user)
    # Serialize changes between administrators, then recheck the acting session.
    execute(db, "SELECT pg_advisory_xact_lock(784225, 4)")
    lock_account(db, user, request)


def target_account(db, uid, version=None):
    old = one(
        db,
        """SELECT id,username,name,role,scope,active,must_change,account_version
                     FROM users WHERE id=:i FOR UPDATE""",
        i=uid,
    )
    if not old:
        raise HTTPException(404, "找不到账号")
    if version is not None and version != old["account_version"]:
        raise HTTPException(409, "账号已更新，请刷新后重新核对")
    return old


@router.post("/people")
def create_person(person: NewPerson, request: Request, db=DB, user=USER):
    admin_write(db, user, request)
    validate_person(db, person)
    if not person.password.strip():
        raise HTTPException(422, "密码不能全为空格")
    if one(db, "SELECT 1 FROM users WHERE username=:u", u=person.username):
        raise HTTPException(409, "账号已存在，请更换账号")
    new = add_user(db, person.username, person.name, person.role, person.password, person.scope)
    execute(
        db,
        "UPDATE users SET active=:a,must_change=:m WHERE id=:i",
        a=person.active,
        m=person.must_change,
        i=new["id"],
    )
    audit(db, user, "创建账号", person.username, after=person.model_dump(exclude={"password"}))
    return {"ok": True, "id": new["id"]}


@router.put("/people/{uid}")
def save_person(uid: int, person: EditPerson, request: Request, db=DB, user=USER):
    admin_write(db, user, request)
    validate_person(db, person)
    old = target_account(db, uid, person.account_version)
    if old["username"] != person.username:
        raise HTTPException(409, "不可更改登录账号")
    if uid == user["id"] and (person.role != "admin" or not person.active):
        raise HTTPException(409, "不能停用自己或移除自己的管理员权限")
    execute(
        db,
        """UPDATE users SET name=:n,role=:r,scope=:s,active=:a,account_version=account_version+1
                   WHERE id=:i""",
        n=person.name,
        r=person.role,
        s=person.scope,
        a=person.active,
        i=uid,
    )
    revoked = 0
    if any(getattr(person, k) != old[k] for k in ("role", "scope", "active")):
        revoked = execute(db, "DELETE FROM sessions WHERE user_id=:i", i=uid).rowcount
    audit(db, user, "更新账号", person.username, old, target_account(db, uid))
    return {"ok": True, "revoked": revoked}


@router.post("/people/{uid}/password")
def reset_password(uid: int, body: ResetPassword, request: Request, db=DB, user=USER):
    admin_write(db, user, request)
    if user["id"] == uid:
        raise HTTPException(409, "请在个人账户中修改本人密码")
    old = target_account(db, uid, body.account_version)
    if not body.password.strip():
        raise HTTPException(422, "密码不能全为空格")
    execute(
        db,
        """UPDATE users SET password_hash=:p,must_change=true,
                  account_version=account_version+1 WHERE id=:i""",
        p=hasher.hash(body.password),
        i=uid,
    )
    count = execute(db, "DELETE FROM sessions WHERE user_id=:i", i=uid).rowcount
    audit(db, user, "重置临时密码", old["username"], after={"撤销会话数": count, "须改密": True})
    return {"revoked": count}


@router.post("/people/{uid}/revoke")
def revoke_sessions(uid: int, request: Request, db=DB, user=USER):
    admin_write(db, user, request)
    if user["id"] == uid:
        raise HTTPException(409, "请在个人账户中退出其他会话")
    target = target_account(db, uid)
    count = execute(db, "DELETE FROM sessions WHERE user_id=:i AND expires>now()", i=uid).rowcount
    audit(db, user, "强制退出", target["username"], after={"撤销会话数": count})
    return {"revoked": count}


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


def recover_exports():
    # A single application process owns the queue. Do not re-run an interrupted
    # report against newer data and present it as the original export.
    with Session.begin() as db:
        execute(
            db,
            """UPDATE exports SET state='失败' WHERE id IN
                (SELECT id FROM exports WHERE state IN ('排队中','处理中') FOR UPDATE SKIP LOCKED)""",
        )


def export_path(job):
    return DATA / "exports" / f"{job}.csv"


def run_export(job, user, filters):
    path = export_path(job)
    temp = path.with_suffix(".part")
    try:
        with Session.begin() as db:
            if not execute(
                db, "UPDATE exports SET state='处理中' WHERE id=:i AND state='排队中'", i=job
            ).rowcount:
                return
        path.parent.mkdir(parents=True, exist_ok=True)
        count = 0
        with Session.begin() as db:
            if not one(db, "SELECT 1 FROM exports WHERE id=:i AND state='处理中' FOR UPDATE", i=job):
                return
            current = one(
                db, "SELECT id,role,scope FROM users WHERE id=:u AND active AND NOT must_change", u=user["id"]
            )
            if (
                not current
                or current["scope"] != user["scope"]
                or current["role"] not in ("admin", "supervisor", "engineer")
            ):
                execute(db, "UPDATE exports SET state='失败' WHERE id=:i", i=job)
                return
            with temp.open("x", encoding="utf-8-sig", newline="") as f:
                writer = csv.writer(f)
                writer.writerow(COLUMNS.values())
                for r in export_rows(db, current, filters):
                    writer.writerow([cell(r.get(k)) for k in COLUMNS])
                    count += 1
            temp.replace(path)
            execute(db, "UPDATE exports SET state='已完成',total=:n WHERE id=:i", i=job, n=count)
            audit(db, user, "导出读数", job, after={"条数": count, "筛选": filters})
    except Exception:
        logging.exception("export failed")
        with Session.begin() as db:
            execute(db, "UPDATE exports SET state='失败' WHERE id=:i", i=job)
        temp.unlink(missing_ok=True)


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


def available(job):
    if job["state"] == "已完成" and not export_path(job["id"]).is_file():
        job["state"] = "已过期"
    return job


@router.get("/exports")
def history(page: int = Query(1, ge=1, le=100000000), db=DB, user=USER):
    require(user, "engineer", "supervisor")
    params = {"u": user["id"], "s": user["scope"]}
    expr = " FROM exports WHERE created_by=:u AND scope=:s"
    jobs = rows(
        db,
        "SELECT id,state,total,filters,created_at" + expr + " ORDER BY id DESC LIMIT 10 OFFSET :skip",
        skip=(page - 1) * 10,
        **params,
    )
    return {
        "items": [available(j) for j in jobs],
        "total": one(db, "SELECT count(*) n" + expr, **params)["n"],
    }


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
    return available(job)


@router.get("/exports/{eid}/download")
def get_export(eid: int, db=DB, user=USER):
    status = state(eid, db, user)["state"]
    if status == "已过期":
        raise HTTPException(410, "临时文件已过期，请重新导出")
    if status != "已完成":
        raise HTTPException(409, "任务未完成")
    path = export_path(eid)
    if not path.is_file():
        raise HTTPException(410, "临时文件已过期，请重新导出")
    audit(db, user, "下载导出", eid)
    return FileResponse(path, filename=f"检验明细-{eid}.csv", media_type="text/csv")
