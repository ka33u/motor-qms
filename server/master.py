"""Local master data and one-way ERP file adapter. No network or ERP writes."""

import hashlib
import hmac
import io
import secrets
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, ConfigDict, Field, ValidationError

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
from .imports import _content, _csv, _download, _hash, _table

router = APIRouter(tags=["基础资料"])
DB, USER = Depends(get_db), Depends(current_user)
SHANGHAI = ZoneInfo("Asia/Shanghai")
SENSITIVE = ("admin", "supervisor", "service")
CATALOG = ("机型", "物料", "图纸版次", "工单", "量具", "供应商", "客户", "设备", "工序", "生产线")
LOCAL = "本地建档"
ERP = "模拟 ERP 导入"
PROOF_KEY = secrets.token_bytes(32)


class Fields(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, str_max_length=128)


class ObjectData(Fields):
    code: str = Field(min_length=1)
    kind: str = Field(min_length=1)
    work_order: str = ""
    model: str = ""
    serial_no: str = ""
    material: str = ""
    drawing: str = ""
    revision: str = ""
    supplier: str = ""
    supplier_batch: str = ""
    receipt: str = ""
    brand: str = ""
    spec: str = ""
    customer: str = ""
    shipped_at: datetime | None = None
    is_batch: bool = False


class SerialData(Fields):
    serial_no: str = Field(min_length=1)


class IssueData(Fields):
    work_order: str = Field(min_length=1)
    code: str = Field(min_length=1)
    issued_at: datetime | None = None


class CatalogData(Fields):
    kind: str = Field(min_length=1)
    code: str = Field(min_length=1)
    name: str = Field(min_length=1)
    note: str = ""


def _fields(model):
    result = model.model_dump()
    for k, value in result.items():
        if isinstance(value, datetime) and value.tzinfo is None:
            result[k] = value.replace(tzinfo=SHANGHAI)
        elif isinstance(value, str) and any(ord(c) < 32 for c in value):
            raise HTTPException(422, "请去除字段中的换行或控制字符")
    return result


def _objects(db, code, serial_no):
    return rows(
        db,
        """SELECT * FROM objects WHERE code IN (:code,:serial)
        OR (serial_no<>'' AND serial_no IN (:code,:serial))""",
        code=code,
        serial=serial_no,
    )


def _check_object(user, data):
    check_scope(user, data["work_order"])
    if data["code"] == data["serial_no"]:
        raise HTTPException(409, "内部码和出厂编号不能相同")
    if data["kind"] == "整机" and data["is_batch"]:
        raise HTTPException(422, "整机请按单台建档")


def _lock(db):
    # Cross-column uniqueness must also hold when two operators register in parallel.
    execute(db, "LOCK TABLE objects IN SHARE ROW EXCLUSIVE MODE")


def _add_object(db, user, data, source):
    result = one(
        db,
        """INSERT INTO objects(code,kind,work_order,model,serial_no,material,drawing,revision,
        supplier,supplier_batch,receipt,brand,spec,customer,shipped_at,is_batch,source)
        VALUES(:code,:kind,:work_order,:model,:serial_no,:material,:drawing,:revision,:supplier,
        :supplier_batch,:receipt,:brand,:spec,:customer,:shipped_at,:is_batch,:source) RETURNING *""",
        **data,
        source=source,
    )
    audit(db, user, "对象建档", data["code"], after=result)
    return result


@router.post("/objects")
def register(body: ObjectData, db=DB, user=USER):
    require(user, "supervisor")
    data = _fields(body)
    _check_object(user, data)
    _lock(db)
    if _objects(db, data["code"], data["serial_no"]):
        raise HTTPException(409, "内部码或出厂编号已占用")
    return _add_object(db, user, data, LOCAL)


@router.post("/objects/{oid}/serial")
def serial(oid: int, body: SerialData, db=DB, user=USER):
    require(user, "supervisor")
    value = _fields(body)["serial_no"]
    _lock(db)
    old = one(db, "SELECT * FROM objects WHERE id=:id", id=oid)
    if not old:
        raise HTTPException(404, "找不到该对象")
    check_scope(user, old["work_order"])
    if old["serial_no"] == value:
        return old
    if old["serial_no"]:
        raise HTTPException(409, "已有出厂编号，不允许覆盖")
    if _objects(db, value, value):
        raise HTTPException(409, "该号码已被内部码或出厂编号占用")
    new = one(db, "UPDATE objects SET serial_no=:value WHERE id=:id RETURNING *", value=value, id=oid)
    audit(db, user, "补录出厂编号", old["code"], before=old, after=new)
    return new


@router.get("/catalog")
def catalog(q: str = "", kind: str = "", page: int = Query(1, ge=1), db=DB, user=USER):
    where = """ FROM catalog WHERE (:kind='' OR kind=:kind)
        AND (kind<>'客户' OR :sensitive) AND (:scope='' OR (kind='工单' AND code=:scope))
        AND concat_ws(' ',kind,code,name,note) ILIKE :search"""
    params = dict(
        kind=kind, scope=user["scope"], sensitive=user["role"] in SENSITIVE, search="%" + q.strip() + "%"
    )
    return {
        "total": one(db, "SELECT count(*) n" + where, **params)["n"],
        "items": rows(
            db, "SELECT *" + where + " ORDER BY id DESC LIMIT 20 OFFSET :off", **params, off=(page - 1) * 20
        ),
    }


def _catalog_scope(user, kind, code):
    if kind not in CATALOG:
        raise HTTPException(422, "资料类别应为 " + "、".join(CATALOG))
    if user["scope"]:
        if kind != "工单":
            raise HTTPException(403, "当前账号仅可维护获授权的工单")
        check_scope(user, code)


def _add_catalog(db, user, data, source):
    new = one(
        db,
        """INSERT INTO catalog(kind,code,name,note,source)
       VALUES(:kind,:code,:name,:note,:source) RETURNING *""",
        **data,
        source=source,
    )
    audit(db, user, "新增基础资料", data["kind"] + "/" + data["code"], after=new)
    return new


@router.post("/catalog")
def add_catalog(body: CatalogData, db=DB, user=USER):
    require(user, "supervisor")
    data = _fields(body)
    _catalog_scope(user, data["kind"], data["code"])
    if one(db, "SELECT id FROM catalog WHERE kind=:kind AND code=:code", **data):
        raise HTTPException(409, "该类别下已有相同编号")
    return _add_catalog(db, user, data, LOCAL)


@router.get("/issues")
def issues(q: str = "", page: int = Query(1, ge=1), db=DB, user=USER):
    where = """ FROM issues r JOIN objects o ON o.id=r.part_id
                WHERE (:scope='' OR (r.work_order=:scope AND o.work_order=:scope))
                AND concat_ws(' ',r.work_order,o.code,o.material,o.supplier_batch) ILIKE :search"""
    params = dict(scope=user["scope"], search="%" + q.strip() + "%")
    return {
        "total": one(db, "SELECT count(*) n" + where, **params)["n"],
        "items": rows(
            db,
            "SELECT r.*,o.code,o.kind,o.material,o.supplier_batch"
            + where
            + " ORDER BY r.issued_at DESC,r.part_id,r.work_order LIMIT 20 OFFSET :off",
            **params,
            off=(page - 1) * 20,
        ),
    }


def _add_issue(db, user, data, source):
    part = get_object(db, user, data["code"])
    check_scope(user, data["work_order"])
    if part["kind"] == "整机":
        raise HTTPException(422, "请选择零件或批次，不能对整机领料")
    new = one(
        db,
        """INSERT INTO issues(work_order,part_id,issued_at,source)
              VALUES(:work_order,:pid,coalesce(:issued_at,now()),:source) RETURNING *""",
        **data,
        pid=part["id"],
        source=source,
    )
    audit(db, user, "工单领料", data["work_order"] + "/" + part["code"], after=new)
    return new


@router.post("/issues")
def issue(body: IssueData, db=DB, user=USER):
    require(user, "supervisor")
    data = _fields(body)
    check_scope(user, data["work_order"])
    return _add_issue(db, user, data, LOCAL)


COLUMNS = {
    "type": "资料类别",
    "code": "编号",
    "name": "名称",
    "kind": "对象类别",
    "work_order": "工单",
    "model": "机型",
    "serial_no": "出厂编号",
    "material": "物料",
    "drawing": "图号",
    "revision": "版次",
    "supplier": "供应商",
    "supplier_batch": "供应商批号",
    "receipt": "入库单号",
    "brand": "品牌",
    "spec": "规格",
    "is_batch": "是否批次",
    "customer": "客户",
    "shipped_at": "发运时间",
    "issued_at": "领料时间",
    "note": "备注",
}
SEED = [
    dict(type="工单", code="ERP-WO-105", name="试验工单 105"),
    dict(type="机型", code="ERP-Y250", name="示例三相异步电动机"),
    dict(type="物料", code="ERP-6314", name="深沟球轴承"),
    dict(type="供应商", code="ERP-S01", name="示例轴承厂"),
    dict(type="对象", code="ERP-M-105", kind="整机", work_order="ERP-WO-105", model="ERP-Y250"),
    dict(
        type="对象",
        code="ERP-B-105",
        kind="轴承",
        work_order="ERP-WO-105",
        material="ERP-6314",
        supplier="示例轴承厂",
        supplier_batch="LOT-105",
        receipt="RK-105",
        is_batch="是",
    ),
    dict(type="领料", code="ERP-B-105", work_order="ERP-WO-105", issued_at="2026-10-18 10:30:00"),
]


@router.get("/erp/example")
def erp_example(format: str = "xlsx", user=USER):
    require(user, "supervisor")
    data = [list(COLUMNS.values())] + [[r.get(key, "") for key in COLUMNS] for r in SEED]
    if format == "csv":
        return _download("模拟ERP基础资料.csv", _csv(data), "text/csv")
    wb = Workbook()
    sheet = wb.active
    sheet.title = "基础资料"
    sheet.freeze_panes = "C2"
    for row in data:
        sheet.append(row)
    for cell in sheet[1]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="155BDB")
        sheet.column_dimensions[get_column_letter(cell.column)].width = (
            26 if cell.column in (3, 18, 19) else 17
        )
    stream = io.BytesIO()
    wb.save(stream)
    return _download(
        "模拟ERP基础资料.xlsx",
        stream.getvalue(),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


def _erp_data(content, name):
    headers, lines = _table(content, name)
    if len(lines) > 2000:
        raise HTTPException(422, "基础资料每批最多 2,000 行，请分批导入")
    keys = {label: key for key, label in COLUMNS.items()}
    keys.update({key: key for key in COLUMNS})
    keys.update({"内部码": "code", "对象编号": "code", "工单号": "work_order", "类别": "kind"})
    unknown = [label for label in headers if label not in keys]
    if unknown:
        raise HTTPException(422, "表头不匹配，请按示例调整 " + "、".join(unknown))
    fields = [keys[h] for h in headers]
    if len(set(fields)) != len(fields) or "code" not in fields:
        raise HTTPException(422, "列名重复或缺少编号列")
    for number, cells, bad in lines:
        row = {k: v for k, v in zip(fields, cells) if v}
        category = row.pop("type", "对象")
        info = dict(line=number, type=category, code=row.get("code", ""), state="新增", reason="")
        try:
            if bad or any(cells[len(fields) :]):
                raise HTTPException(422, "存在公式、错误值或未命名列，请核对原表")
            if category == "对象":
                if "is_batch" in row:
                    row["is_batch"] = {"是": True, "否": False}.get(row["is_batch"], row["is_batch"])
                data = ObjectData(**row)
            elif category == "领料":
                data = IssueData(**row)
            else:
                data = CatalogData(**{**row, "kind": category})
            yield info, _fields(data)
        except ValidationError as exc:
            error = exc.errors()[0]
            key = error["loc"][0]
            info.update(state="错误", reason=COLUMNS.get(key, key) + " 缺失、格式错误或与该类别不符")
            yield info, None
        except HTTPException as exc:
            info.update(state="错误", reason=exc.detail)
            yield info, None


def _plan(db, user, content, name):
    inputs = list(_erp_data(content, name))
    identifiers, unique, batch_objects = set(), set(), {}
    writes = []
    # Resolve issue records after all object declarations, regardless of input order.
    for info, data in sorted(inputs, key=lambda pair: pair[0]["type"] == "领料"):
        if data is None:
            continue
        category, code = info["type"], data["code"]
        try:
            if category == "对象":
                _check_object(user, data)
                both = {code, data["serial_no"]} - {""}
                if identifiers & both:
                    raise HTTPException(409, "文件中存在重复的内部码或出厂编号")
                identifiers.update(both)
                matches = _objects(db, code, data["serial_no"])
                old = matches[0] if matches else None
                if old and (
                    len(matches) != 1 or old["code"] != code or old["work_order"] != data["work_order"]
                ):
                    raise HTTPException(409, "编号已占用，不能覆盖")
                if old and not data["serial_no"]:
                    # A local factory number may have been assigned after this ERP extract.
                    data["serial_no"] = old["serial_no"]
                batch_objects[code] = data
                info["summary"] = data["kind"] + " · " + (data["work_order"] or "未关联工单")
                add = _add_object
            elif category == "领料":
                check_scope(user, data["work_order"])
                part = batch_objects.get(code) or get_object(db, user, code)
                if part["kind"] == "整机":
                    raise HTTPException(422, "领料编号应指向零件或批次")
                old = one(
                    db,
                    """SELECT r.*,o.code FROM issues r JOIN objects o ON o.id=r.part_id
                           WHERE o.code=:code AND r.work_order=:wo""",
                    code=code,
                    wo=data["work_order"],
                )
                if old and not data["issued_at"]:
                    data["issued_at"] = old["issued_at"]
                info["summary"] = data["work_order"]
                add = _add_issue
            else:
                _catalog_scope(user, category, code)
                old = one(db, "SELECT * FROM catalog WHERE kind=:kind AND code=:code", **data)
                info["summary"] = data["name"]
                add = _add_catalog
            identity = (category, code, data.get("work_order", ""))
            if identity in unique:
                raise HTTPException(409, "文件中该条资料重复")
            unique.add(identity)
            if old:
                if any(v != old[k] for k, v in data.items()):
                    raise HTTPException(409, "同一编号的资料已存在且内容不同，禁止覆盖")
                info.update(state="跳过", reason="与现有资料一致")
            else:
                writes.append((add, data))
        except HTTPException as exc:
            info.update(state="冲突" if exc.status_code == 409 else "错误", reason=exc.detail)
    return [info for info, data in inputs], writes


@router.post("/erp/{stage}")
def erp_import(stage: str, file: UploadFile = File(), token: str = Form(""), db=DB, user=USER):
    require(user, "supervisor")
    if stage not in ("preview", "confirm"):
        raise HTTPException(404, "未知的导入操作")
    content = _content(file)
    if stage == "confirm":
        _lock(db)
        execute(db, "LOCK TABLE catalog,issues IN SHARE ROW EXCLUSIVE MODE")
    result, writes = _plan(db, user, content, file.filename)
    errors = sum(r["state"] in ("错误", "冲突") for r in result)
    digest = hashlib.sha256(content).hexdigest()
    signature = _hash((user["id"], user["scope"], digest, file.filename, result))
    proof = hmac.digest(PROOF_KEY, signature.encode(), "sha256").hex()
    summary = dict(
        total=len(result),
        created=len(writes),
        skipped=sum(r["state"] == "跳过" for r in result),
        errors=errors,
    )
    if stage == "preview":
        return {**summary, "rows": result, "token": proof if not errors else ""}
    if errors or not secrets.compare_digest(proof.encode(), token.encode()):
        raise HTTPException(409, "资料状态有变化或校验未通过，未写入，请重新预览")
    for insert, data in writes:
        insert(db, user, data, ERP)
    audit(db, user, "模拟 ERP 导入", file.filename, after={**summary, "sha256": digest})
    return summary
