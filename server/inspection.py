"""Template versioning, exact-value judgements, inspection workflow and queries."""

import hashlib
import json
import re
from collections import Counter
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy import text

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

router = APIRouter(tags=["检验与判定"])
LOCAL = ZoneInfo("Asia/Shanghai")
DB, USER = Depends(get_db), Depends(current_user)
MATCH_KEYS = ("material", "drawing", "revision", "process")
SOURCE_FIELDS = {
    "requirement": ("原表要求", 2000),
    "control_class": ("控制级别", 1),
    "source_ref": ("来源单元格", 250),
    "source_sha256": ("原表 SHA-256", 64),
}


def _json(value):
    return json.dumps(value, default=str, ensure_ascii=False, allow_nan=False)


def _check(ok, message, status=422):
    if not ok:
        raise HTTPException(status, message)


def _str(value):
    return "" if value is None else str(value).strip()


def _int(v, label="编号", low=1, high=2147483647):
    try:
        number = int(str(v))
    except (TypeError, ValueError):
        raise HTTPException(422, f"{label}必须是整数")
    _check(low <= number <= high, f"{label}须在 {low} 至 {high} 之间")
    return number


def _number(v, label):
    """Never round for comparison. SQL NUMERIC columns have no scale modifier."""
    if not _str(v):
        return None
    try:
        n = Decimal(_str(v))
    except InvalidOperation:
        raise HTTPException(422, f"{label}不是有效数值")
    _check(
        n.is_finite()
        and abs(n.adjusted()) <= 100
        and len(str(v)) <= 128
        and re.fullmatch(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", _str(v)),
        f"{label}不是有效数值",
    )
    return n


def _when(value):
    if not value:
        return datetime.now(LOCAL)
    if isinstance(value, datetime):
        dt = value
    else:
        try:
            dt = datetime.fromisoformat(str(value))
        except ValueError:
            raise HTTPException(422, "日期或时间格式错误")
    return dt.astimezone(LOCAL) if dt.tzinfo else dt.replace(tzinfo=LOCAL)


def _check_version(data, old, label):
    """Compare the server timestamp after obtaining the row lock, before writing."""
    if data is not None and "updated_at" in data:
        value = data["updated_at"]
        _check(isinstance(value, (str, datetime)) and value, f"{label}版本无效，请刷新", 409)
        _check(_when(value) == old["updated_at"], f"{label}已被修改，请刷新后核对", 409)


def _item(raw, previous=None):
    _check(isinstance(raw, dict), "检验项目必须包含项目码和名称")
    item = {k: _str(raw.get(k)) for k in ("code", "name", "unit", "point", "type")}
    code = item["code"]
    _check(code and item["name"], "请填写项目码和名称")
    _check(item["type"] in ("number", "enum", "pass", "text"), f"{code} 项目类型错误")
    # Keep the source text verbatim, separate from the explicit judgement rules.
    # Older editors may omit these optional fields when updating an existing code.
    prior = (previous or {}).get(code, {})
    for key, (label, limit) in SOURCE_FIELDS.items():
        value = raw.get(key, prior.get(key))
        value = "" if value is None else value
        _check(isinstance(value, str) and "\x00" not in value, f"{code} {label}须为有效文本")
        _check(len(value) <= limit, f"{code} {label}不能超过 {limit} 个字符")
        item[key] = value
    _check(item["control_class"] in ("", "A", "B", "C"), f"{code} 控制级别须为空或 A、B、C")
    _check(
        not item["source_sha256"] or re.fullmatch(r"[a-fA-F0-9]{64}", item["source_sha256"]),
        f"{code} 原表 SHA-256 须为空或 64 位十六进制摘要",
    )
    item["repeat"] = _int(raw.get("repeat", 1), "重复次数", 1, 1000)
    item["precision"] = _int(raw.get("precision") or 0, "精度", 0, 20)
    for key in ("min_inclusive", "max_inclusive", "required", "attachment"):
        flag = raw.get(key, key != "attachment")
        _check(isinstance(flag, bool), f"{code} {key} 必须为布尔值")
        item[key] = flag
    low, high = (_number(raw.get(k), code) if item["type"] == "number" else None for k in ("min", "max"))
    if low is not None and high is not None:
        _check(
            low < high or low == high and item["min_inclusive"] and item["max_inclusive"],
            f"{code} 上下限区间为空",
        )
    item["min"] = str(low) if low is not None else None
    item["max"] = str(high) if high is not None else None
    opts = raw.get("options") or []
    _check(isinstance(opts, list), f"{code} 枚举值须为列表")
    item["options"] = list(dict.fromkeys(_str(v) for v in opts if _str(v)))
    if item["type"] == "enum":
        _check(item["options"], f"{code} 需要枚举值")
    return item


def _template_values(data, previous_items=()):
    values = {k: _str(data.get(k)) for k in ("name", "kind", *MATCH_KEYS)}
    _check(values["name"] and values["kind"], "请填写模板名称和对象类别")
    values["effective"] = _when(data.get("effective")).date()
    raw_items = data.get("items") or []
    _check(isinstance(raw_items, list) and len(raw_items) <= 500, "每个模板最多 500 个项目")
    previous = {item["code"]: item for item in previous_items}
    items = [_item(x, previous) for x in raw_items]
    _check(len({x["code"] for x in items}) == len(items), "项目码不能重复")
    values["items"] = _json(items)
    return values


def _insert_template(db, user_id, data, family=None, version=1, status="草稿"):
    return one(
        db,
        """INSERT INTO templates
        (family,version,name,kind,material,drawing,revision,process,effective,items,created_by,status)
        VALUES (:family,:version,:name,:kind,:material,:drawing,:revision,:process,:effective,
                CAST(:items AS jsonb),:uid,:status) RETURNING *""",
        family=family or uuid4(),
        version=version,
        uid=user_id,
        status=status,
        **_template_values(data),
    )


@router.get("/templates")
def templates(kind: str = "", status: str = "", db=DB, user=USER):
    return rows(
        db,
        """SELECT * FROM templates WHERE (:kind='' OR kind=:kind)
        AND (:status='' OR status=:status) ORDER BY id DESC""",
        kind=kind,
        status=status,
    )


@router.post("/templates")
def new_template(data: dict, db=DB, user=USER):
    require(user, "supervisor")
    new = _insert_template(db, user["id"], data)
    audit(db, user, "新建模板", f"模板#{new['id']}", None, new)
    return new


def _template(db, tid, lock=""):
    t = one(db, "SELECT * FROM templates WHERE id=:tid " + lock, tid=tid)
    _check(t, "模板不存在", 404)
    return t


@router.put("/templates/{tid}")
def edit_template(tid: int, data: dict, db=DB, user=USER):
    require(user, "supervisor")
    old = _template(db, tid, "FOR UPDATE")
    _check_version(data, old, "模板")
    _check(old["status"] == "草稿", "仅可编辑草稿模板，请复制后再修改", 409)
    new = one(
        db,
        """UPDATE templates SET name=:name,kind=:kind,material=:material,drawing=:drawing,
        revision=:revision,process=:process,effective=:effective,items=CAST(:items AS jsonb),
        updated_at=clock_timestamp() WHERE id=:tid RETURNING *""",
        tid=tid,
        **_template_values({**old, **data}, old["items"]),
    )
    audit(db, user, "编辑模板", f"模板#{tid}", old, new)
    return new


@router.post("/templates/{tid}/{action}")
def change_template(tid: int, action: str, data: dict | None = None, db=DB, user=USER):
    """publish 发布，disable 停用，copy 从任意版本创建下一版本的草稿。"""
    require(user, "supervisor")
    old = _template(db, tid, "FOR UPDATE")
    _check_version(data, old, "模板")
    _check(action in ("publish", "disable", "copy"), "未知模板操作", 404)
    if action == "copy":
        # Serialize version allocation even when two users copy different versions.
        execute(db, "SELECT pg_advisory_xact_lock(hashtext(:family))", family=str(old["family"]))
        number = one(
            db, "SELECT max(version)+1 AS n FROM templates WHERE family=:family", family=old["family"]
        )["n"]
        new = _insert_template(db, user["id"], old, old["family"], number)
        label = "复制模板"
    else:
        publish = action == "publish"
        _check(old["status"] == ("草稿" if publish else "已发布"), "模板状态已经变化", 409)
        _check(old["items"], "请配置至少一个检验项目")
        new = one(
            db,
            """UPDATE templates SET status=:status,updated_at=clock_timestamp()
                      WHERE id=:tid RETURNING *""",
            status="已发布" if publish else "已停用",
            tid=tid,
        )
        label = "发布模板" if publish else "停用模板"
    audit(db, user, label, f"模板#{new['id']}", old, new)
    return new


def _candidates(db, obj, attrs, when):
    candidates = rows(
        db,
        """SELECT DISTINCT ON (family) * FROM templates
         WHERE kind=:kind AND status='已发布' AND effective<=:day
         AND (material='' OR material=:material) AND (drawing='' OR drawing=:drawing)
         AND (revision='' OR revision=:revision) AND (process='' OR process=:process)
         ORDER BY family,version DESC""",
        kind=obj["kind"],
        day=when.date(),
        **attrs,
    )
    if not candidates:
        return []

    def rank(t):
        return sum(bool(t[k]) for k in MATCH_KEYS)

    best = max(map(rank, candidates))
    return sorted((x for x in candidates if rank(x) == best), key=lambda x: -x["id"])


def _attrs(obj, data):
    attrs = {k: _str(data.get(k)) or _str(obj.get(k)) for k in MATCH_KEYS}
    _check(not obj["material"] or attrs["material"] == obj["material"], "物料码与对象档案不符")
    return attrs


@router.get("/templates/match")
def match_templates(code: str, request: Request, db=DB, user=USER):
    """按对象编号、日期和已配置条件返回最高优先级候选。冲突需人工明确选择。"""
    obj = get_object(db, user, code)
    q = request.query_params
    return _candidates(db, obj, _attrs(obj, q), _when(q.get("date") or q.get("inspected_at")))


def seed_templates(db):
    """Only used with explicit demo setup. No drawing or acceptance limits are invented."""
    examples = {
        ("转轴", "转轴加工检验"): [
            ("DIA_DE", "驱动端轴承挡直径", "mm"),
            ("DIA_NDE", "非驱动端轴承挡直径", "mm"),
            ("RUNOUT", "跳动", "mm"),
            ("HARDNESS", "硬度", "HRC"),
            ("RA", "粗糙度", "μm"),
        ],
        ("轴承", "轴承来料检验"): [("ID", "内径", "mm"), ("OD", "外径", "mm"), ("DEFECT", "缺陷", "")],
        ("整机", "整机出厂试验"): [
            ("R_UV", "U-V 电阻", "Ω"),
            ("R_VW", "V-W 电阻", "Ω"),
            ("R_WU", "W-U 电阻", "Ω"),
            ("IR", "绝缘", "MΩ"),
            ("HV", "耐压结果", ""),
            ("I0", "空载电流", "A"),
            ("P0", "空载功率", "W"),
            ("RPM", "转速", "r/min"),
            ("VIB", "振动", "mm/s"),
        ],
    }
    for (kind, name), specs in examples.items():
        if one(db, "SELECT id FROM templates WHERE name=:name", name=name):
            continue
        items = [
            dict(
                code=c,
                name=n,
                unit=u,
                type={"DEFECT": "text", "HV": "pass"}.get(c, "number"),
                precision=3,
                required=i == 0,
            )
            for i, (c, n, u) in enumerate(specs)
        ]
        _insert_template(
            db, None, dict(kind=kind, name=name, effective="2000-01-01", items=items), status="已发布"
        )


def _judgement(item, raw, label):
    """Return the numeric input and verdict separately; a recorded zero is a measurement."""
    if raw in ("", "未测", "不适用"):
        return None, raw or "空值", "缺少必检读数" if item["required"] else ""
    if item["type"] == "number":
        value = _number(raw, label)
        configured = False
        for key, name in (("min", "下限"), ("max", "上限")):
            if item[key] is None:
                continue
            configured = True
            limit = Decimal(item[key])
            inclusive = item[key + "_inclusive"]
            outside = value < limit if key == "min" else value > limit
            if outside or (not inclusive and value == limit):
                edge = "含" if inclusive else "不含"
                return value, "不合格", f"实测 {raw}，{name} {limit}（{edge}边界）"
        return (value, "合格", "") if configured else (value, "待判定", "未配置数值判据")
    if item["type"] == "pass":
        _check(raw in ("合格", "不合格"), f"{label} 请填写合格或不合格")
        return None, raw, "" if raw == "合格" else "人工判定不合格"
    if item["type"] == "enum":
        _check(raw in item["options"], f"{label} 不在允许值范围内")
    return None, "待判定", "描述项未配置判定规则"


def _evaluate(items, data, user, inspected_at, previous=None, *, batch=False):
    details = data.get("details", {})
    declared = _str(details.get("抽样数"))
    samples = _int(declared, "抽样数", 1, 100000) if declared else None
    old_by_id = {str(r["id"]): r for r in previous["readings"]} if previous else {}
    by_code = {item["code"]: item for item in items}
    inputs = data.get("readings", [])
    _check(isinstance(inputs, list) and len(inputs) <= 20000, "单张检验单最多 20000 条读数")
    measured = Counter()
    records, sample_lines, failures = [], {}, []
    item_lines, invalid = {}, set()
    for idx, r in enumerate(inputs, start=1):
        _check(isinstance(r, dict), f"第 {idx} 行读数格式错误")
        code = _str(r.get("item_code"))
        item = by_code.get(code)
        label = f"第 {idx} 行：{code}"
        _check(item, f"{label} 项目码不存在")
        unit = _str(r.get("unit", item["unit"]))
        _check(unit == item["unit"], f"{label} 单位错误，应为 {item['unit'] or '空'}")
        source = str(r["raw"]) if r.get("raw") is not None else None
        value, result, reason = _judgement(item, _str(source), label)
        converted = _number(r.get("converted"), f"{label} 换算值")
        basis = _str(r.get("basis"))
        if converted is not None:
            _check(value is not None and basis, f"{label} 换算值必须同时填写数字原值和换算依据")
        sample = _str(r.get("sample"))
        point = _str(r.get("point"))
        has_value = result not in ("空值", "未测", "不适用")
        # Keep even entirely unmeasured samples in the required-project checks.
        # Empty optional UI placeholders alone do not create additional samples.
        if result != "空值" or item["required"]:
            sample_lines.setdefault(sample, idx)
            item_lines.setdefault((sample, code), idx)
        if has_value:
            if item["point"] and not point:
                failures.append(f"{label} 请填写测点，模板指定 {item['point']}")
                invalid.add((sample, code))
                if result == "合格":
                    result, reason = "待判定", "缺少指定测点"
            # Additional points may be recorded but cannot satisfy a required point.
            if not item["point"] or point == item["point"]:
                measured[sample, code] += 1
        elif item["required"]:
            failures.append(f"{label} 必检项目标记为{result}，请完成实测")
            invalid.add((sample, code))
        reading = dict(
            item_code=code,
            sample=sample,
            point=point,
            condition=_str(r.get("condition")),
            raw=source,
            unit=unit,
            value=value,
            converted=converted,
            basis=basis,
            instrument=_str(r.get("instrument")),
            measured_by=user["id"],
            measured_at=_when(r.get("measured_at") or inspected_at),
            result=result,
            reason=reason,
        )
        # Never accept measured_by from an API client. Preserve the original
        # operator only for unmodified readings of this same draft.
        old = old_by_id.pop(_str(r.get("id")), None)
        keys = (
            "item_code",
            "sample",
            "point",
            "condition",
            "raw",
            "unit",
            "basis",
            "instrument",
            "measured_at",
        )
        if (
            old
            and all(reading[k] == old[k] for k in keys)
            and _number(old["converted"], "换算值") == converted
        ):
            reading["measured_by"] = old["measured_by"]
        records.append(reading)
    if not sample_lines:
        failures.append("请填写实测结果")
    elif not any(item["required"] for item in items):
        observed = {sample for sample, _ in measured}
        for sample, idx in sample_lines.items():
            if sample not in observed:
                failures.append(f"第 {idx} 行：请填写该样件的实测结果")
                break
    if (
        batch
        and not declared
        and any(item.get("source_ref", "").startswith("HD/JL-ZL-02") for item in items)
    ):
        failures.append("请按实际检验情况填写抽样数，原表样件栏数不能代替抽样数")
    if _str(details.get("送检数")):
        _check((samples or len(sample_lines)) <= _int(details["送检数"], "送检数"), "抽样数不得大于送检数")
    if len(sample_lines) > 1 and "" in sample_lines:
        failures.append(f"第 {sample_lines['']} 行：多个样件请分别填写样件号")
    if samples and len(sample_lines) < samples:
        failures.append(f"请填写 {samples} 个样件的独立样件号及读数")
    if samples and len(sample_lines) > samples:
        failures.append("实际样件数超过填写的抽样数，请核对样件号")
    for item in items:
        if not item["required"]:
            continue
        for sample, idx in sample_lines.items():
            key = (sample, item["code"])
            if key not in invalid and measured[key] < item["repeat"]:
                idx = item_lines.get(key, idx)
                point_label = f" 测点 {item['point']}" if item["point"] else ""
                sample_label = f"样件 {sample} " if sample else ""
                failures.append(
                    f"第 {idx} 行：{sample_label}必检项目 {item['name']}{point_label} "
                    f"需要 {item['repeat']} 个有效读数"
                )
                break
    outcomes = {r["result"] for r in records}
    if "不合格" in outcomes:
        result = "不合格"
    elif failures or "待判定" in outcomes or "合格" not in outcomes:
        result = "待判定"
    else:
        result = "合格"
    return records, result, failures


def prepare_inspection(db, user, data, previous=None):
    """Validates without inserting rows. Shared by import preview and manual entry."""
    require(user, "inspector", "supervisor")
    obj = get_object(db, user, data.get("code"))
    when = _when(data.get("inspected_at"))
    details = data.get("details") or {}
    _check(isinstance(details, dict), "扩展信息应为键值对")
    attrs = _attrs(obj, data)
    reason = _str(data.get("reason"))
    parent = data.get("parent_id")
    root = None
    if previous:
        _check(obj["id"] == previous["object_id"], "既有单据不能更换对象", 409)
        parent, root, reason = previous["parent_id"], previous["root_id"], previous["reason"]
    elif parent:
        parent = _int(parent)
        link = one(
            db, """SELECT object_id,status,root_id FROM inspections WHERE id=:id FOR SHARE""", id=parent
        )
        _check(
            link and link["object_id"] == obj["id"] and link["status"] == "已审核",
            "复检须关联同一对象的已审核单据",
            409,
        )
        _check(reason, "请填写返工或复检原因")
        root = link["root_id"] or parent
    else:
        parent = None
    record = dict(
        object_id=obj["id"],
        drawing=attrs["drawing"],
        revision=attrs["revision"],
        process=attrs["process"],
        device=_str(data.get("device")),
        details=details,
        inspected_at=when,
        inspector_id=previous["inspector_id"] if previous else user["id"],
        parent_id=parent,
        root_id=root,
        reason=reason,
        code=obj["code"],
    )
    if data.get("archive") and previous is None:
        _check(not parent and data.get("inspected_at"), "归档需要提供原始日期，不可作为复检")
        return dict(
            **record,
            template_id=None,
            template_name=_str(details.get("类型")) or "历史原件",
            snapshot={},
            readings=[],
            issues=[],
            status="仅归档",
            result="待补录",
        )
    tid = _int(data["template_id"]) if data.get("template_id") else None
    if previous and previous["template_id"]:
        _check(tid in (None, previous["template_id"]), "既有单据不能更换模板版本", 409)
        for key in ("drawing", "revision", "process"):
            _check(
                key not in data or _str(data[key]) == previous[key],
                "图号、版次和工序已固化，请另建单据",
                409,
            )
            record[key] = previous[key]
        template = previous["snapshot"]
    else:
        candidates = _candidates(db, obj, attrs, when)
        _check(candidates, "未匹配到适用的已发布模板，请核对类别、图号、版次、工序及日期")
        _check(tid or len(candidates) == 1, "有多条同优先级模板，请明确选择", 409)
        template = next((t for t in candidates if not tid or t["id"] == tid), None)
        _check(template, "所选模板不在当前适用版本内，请重新匹配", 409)
    readings, result, issues = _evaluate(
        template["items"],
        {**data, "details": details},
        user,
        when,
        previous,
        batch=obj["is_batch"] or obj["kind"] == "轴承",
    )
    return dict(
        **record,
        template_id=template["id"],
        template_name=template["name"],
        snapshot=template,
        readings=readings,
        issues=issues,
        status="草稿",
        result=result,
    )


def _write(db, r, iid=None):
    params = {
        **r,
        "snapshot": _json(r["snapshot"]),
        "details": _json(r["details"]),
        "issues": _json(r["issues"]),
    }
    if iid is None:
        iid = one(
            db,
            """INSERT INTO inspections(object_id,template_id,template_name,snapshot,drawing,revision,
            process,device,details,inspected_at,inspector_id,parent_id,root_id,reason,status,result,issues)
            VALUES (:object_id,:template_id,:template_name,CAST(:snapshot AS jsonb),:drawing,:revision,
            :process,:device,CAST(:details AS jsonb),:inspected_at,:inspector_id,:parent_id,:root_id,
            :reason,:status,:result,CAST(:issues AS jsonb)) RETURNING id""",
            **params,
        )["id"]
    else:
        execute(
            db,
            """UPDATE inspections SET template_id=:template_id,template_name=:template_name,
            snapshot=CAST(:snapshot AS jsonb),drawing=:drawing,revision=:revision,process=:process,
            device=:device,details=CAST(:details AS jsonb),inspected_at=:inspected_at,
            result=:result,issues=CAST(:issues AS jsonb),status='草稿',updated_at=clock_timestamp()
            WHERE id=:id""",
            id=iid,
            **params,
        )
        execute(db, "DELETE FROM readings WHERE inspection_id=:id", id=iid)
    if r["snapshot"]:
        db.execute(
            text("""INSERT INTO inspection_items (inspection_id,item_code,item_name,criteria)
                          VALUES (:id,:code,:name,CAST(:criteria AS jsonb)) ON CONFLICT DO NOTHING"""),
            [
                dict(id=iid, code=i["code"], name=i["name"], criteria=_json(i))
                for i in r["snapshot"]["items"]
            ],
        )
    if r["readings"]:
        db.execute(
            text("""INSERT INTO readings(inspection_id,item_code,sample,point,condition,raw,unit,value,
                           converted,basis,instrument,measured_by,measured_at,result,reason)
                           VALUES (:id,:item_code,:sample,:point,:condition,:raw,:unit,:value,:converted,
                           :basis,:instrument,:measured_by,:measured_at,:result,:reason)"""),
            [dict(id=iid, **reading) for reading in r["readings"]],
        )
    return iid


_BASE = """ FROM inspections i JOIN objects o ON o.id=i.object_id
          JOIN users u ON u.id=i.inspector_id LEFT JOIN users v ON v.id=i.reviewer_id """
_WHO = """o.code,o.serial_no,o.work_order,o.model,o.kind,o.material,o.supplier,o.supplier_batch,
          o.is_batch,u.name AS inspector,v.name AS reviewer"""
# Both single-sheet and streaming queries read the frozen item, never the live template.
_SOURCE_COLUMNS = ", ".join(f"COALESCE(a.criteria->>'{key}', '') AS {key}" for key in SOURCE_FIELDS)


def _sheet(db, user, iid, lock=False):
    sheet = one(
        db, f"SELECT i.*,{_WHO} {_BASE} WHERE i.id=:id" + (" FOR UPDATE OF i" if lock else ""), id=iid
    )
    _check(sheet, "检验单不存在", 404)
    check_scope(user, sheet["work_order"])
    sheet["readings"] = rows(
        db,
        f"""SELECT r.*,a.item_name,m.name AS measurer,{_SOURCE_COLUMNS},
            CAST(r.value AS text) AS exact_value,CAST(r.converted AS text) AS exact_converted
            FROM readings r JOIN inspection_items a USING(inspection_id,item_code)
            JOIN users m ON m.id=r.measured_by WHERE r.inspection_id=:id ORDER BY r.id""",
        id=iid,
    )
    for r in sheet["readings"]:
        r["value"] = r.pop("exact_value")
        r["converted"] = r.pop("exact_converted")
    sheet["linked"] = rows(
        db,
        """SELECT id,no,parent_id,inspected_at,result,status,release,reason
           FROM inspections WHERE (id=:root OR root_id=:root) AND id<>:id ORDER BY id""",
        id=iid,
        root=sheet["root_id"] or iid,
    )
    return sheet


def create_inspection(db, user, data):
    record = prepare_inspection(db, user, data)
    new = _sheet(db, user, _write(db, record))
    label = "历史归档" if new["status"] == "仅归档" else "新建复检" if new["parent_id"] else "新建检验"
    audit(db, user, label, new["no"], None, new)
    return new


@router.post("/inspections")
def new_inspection(data: dict, db=DB, user=USER):
    """可选 client_request_id 为一轮手工建单的 UUID。重试返回已有单据，变更内容返回 409。"""
    require(user, "inspector", "supervisor")
    _check(not data.get("archive"), "请通过原件归档上传对应文件")
    if "client_request_id" not in data:
        return create_inspection(db, user, data)

    _check(isinstance(data["client_request_id"], str), "建单请求编号必须是 UUID")
    try:
        request_id = UUID(data["client_request_id"].strip())
    except ValueError as exc:
        raise HTTPException(422, "建单请求编号必须是 UUID") from exc
    payload = {key: value for key, value in data.items() if key != "client_request_id"}
    # Hash the original input, before resolving the current template or filling
    # default timestamps. Preserve sample order, raw values and JSON types.
    try:
        body = json.dumps(
            payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        )
        digest = hashlib.sha256(body.encode()).hexdigest()
    except ValueError as exc:
        raise HTTPException(422, "建单数据包含无效字符或数值") from exc

    # A concurrent retry waits for completion or rollback of the first request.
    # The full key is checked separately, so lock hash collisions only serialize.
    execute(
        db,
        "SELECT pg_advisory_xact_lock(CAST(:uid AS integer), hashtext(:key))",
        uid=user["id"],
        key=str(request_id),
    )
    identity = {"uid": user["id"], "rid": request_id}
    previous = one(
        db,
        """SELECT inspection_id,request_sha256 FROM inspection_creation
           WHERE inspector_id=:uid AND client_request_id=:rid""",
        **identity,
    )
    if previous:
        # Check current work-order scope even if the account originally created it.
        doc = _sheet(db, user, previous["inspection_id"], lock=True)
        if previous["request_sha256"] != digest:
            return JSONResponse(
                status_code=409,
                content={
                    "detail": f"该请求已生成检验单 {doc['no']}，提交内容已变化，请核对原单。",
                    "inspection_id": doc["id"],
                    "no": doc["no"],
                },
            )
        return {**doc, "replayed": True}

    doc = create_inspection(db, user, payload)
    execute(
        db,
        """INSERT INTO inspection_creation(inspector_id,client_request_id,request_sha256,inspection_id)
           VALUES (:uid,:rid,:sha,:iid)""",
        **identity,
        sha=digest,
        iid=doc["id"],
    )
    return {**doc, "replayed": False}


@router.get("/inspections/{iid}")
def get_inspection(iid: int, db=DB, user=USER):
    return _sheet(db, user, iid)


def _owner(user, sheet):
    require(user, "inspector", "supervisor")
    _check(
        user["role"] in ("supervisor", "admin") or user["id"] == sheet["inspector_id"],
        "仅经办检验员或主管可操作",
        403,
    )


@router.put("/inspections/{iid}")
def save_draft(iid: int, data: dict, db=DB, user=USER):
    old = _sheet(db, user, iid, True)
    _owner(user, old)
    _check(old["status"] in ("草稿", "已退回", "仅归档"), "当前单据已锁定，不能编辑", 409)
    _check_version(data, old, "单据")
    if old["status"] == "已退回":
        _check(_str(data.get("reason")), "请填写修改原因")
    record = prepare_inspection(db, user, {**old, **data}, old)
    _write(db, record, iid)
    new = _sheet(db, user, iid)
    action = {"仅归档": "补录原件", "已退回": "修订检验"}.get(old["status"], "保存检验")
    changes = {**new, "修改原因": data["reason"]} if old["status"] == "已退回" else new
    audit(db, user, action, old["no"], old, changes)
    return new


def _check_submission(db, old, user):
    """Recheck saved data, including legacy drafts, against only the frozen rules."""
    items = old["snapshot"].get("items")
    _check(items, "缺少检验项目快照，不能提交或放行", 409)
    _, result, issues = _evaluate(
        items, old, user, old["inspected_at"], old, batch=old["is_batch"] or old["kind"] == "轴承"
    )
    _check(not issues, "；".join(issues))
    _check(result == old["result"], "读数与已存结论不一致，请重新核对并保存", 409)
    if any(x["attachment"] for x in items):
        _check(
            one(db, "SELECT 1 FROM file_links WHERE inspection_id=:id", id=old["id"]), "模板要求上传附件"
        )


def change_sheet(iid: int, action: str, data: dict | None = None, db=DB, user=USER):
    """submit 提交，approve 复核，return 退回，correct 解锁更正，void 作废。"""
    data = data or {}
    actions = {
        "submit": ("提交", ("草稿",), "待复核"),
        "approve": ("复核", ("待复核",), "已审核"),
        "return": ("退回", ("待复核",), "已退回"),
        "correct": ("更正", ("已审核",), "已退回"),
        "void": ("作废", ("草稿", "已退回", "待复核", "已审核", "仅归档"), "已作废"),
    }
    _check(action in actions, "未知单据操作", 404)
    old = _sheet(db, user, iid, True)
    if action == "submit":
        _owner(user, old)
    else:
        require(user, "supervisor")
    label, allowed, status = actions[action]
    _check(old["status"] in allowed, f"当前状态不能{label}", 409)
    _check_version(data, old, "单据")
    reason = _str(data.get("reason"))
    release = "未放行"
    if action == "submit":
        _check_submission(db, old, user)
        execute(
            db,
            """UPDATE inspections SET status=:status,submitted_by=:uid,submitted_at=clock_timestamp(),
            reviewer_id=NULL,reviewed_at=NULL,updated_at=clock_timestamp() WHERE id=:id""",
            status=status,
            uid=user["id"],
            id=iid,
        )
    else:
        if action == "approve":
            _check(user["id"] not in (old["inspector_id"], old["submitted_by"]), "请由另一位主管复核", 403)
            release = _str(data.get("release")) or "未放行"
            _check(release in ("未放行", "已放行", "拒收"), "放行状态错误")
            if release == "已放行":
                _check(old["result"] == "合格", "未满足判据，不得放行")
                _check_submission(db, old, user)
                if old["is_batch"] or old["kind"] == "轴承":
                    _check(reason, "抽样判定不能代替批次接收，请填写人工复核批次的依据")
        if action != "approve" or release == "拒收":
            _check(reason, f"请填写{label}理由")
        execute(
            db,
            """UPDATE inspections SET status=:status,release=:release,review_reason=:reason,
                   reviewer_id=:uid,reviewed_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=:id""",
            status=status,
            release=release,
            reason=reason,
            uid=user["id"],
            id=iid,
        )
    new = _sheet(db, user, iid)
    audit(db, user, label, new["no"], old, new)
    return new


# Static action paths keep file uploads independent of router include order.
def _register_action(action):
    def endpoint(iid: int, data: dict | None = None, db=DB, user=USER):
        return change_sheet(iid, action, data, db, user)

    router.add_api_route(
        "/inspections/{iid}/" + action, endpoint, name="inspection_" + action, methods=["POST"]
    )


for _action in ("submit", "approve", "return", "correct", "void"):
    _register_action(_action)


_LIST = f"""i.id,i.no,i.object_id,i.inspected_at,i.inspector_id,i.reviewer_id,i.release,i.status,
    i.result,i.reason,i.review_reason,i.drawing,i.revision,i.process,i.device,i.template_name,
    i.template_id,i.parent_id,i.root_id,i.created_at,i.updated_at,i.snapshot->>'version' AS version,
    {_WHO}"""
_READING_JOIN = """ JOIN readings r ON r.inspection_id=i.id
    JOIN inspection_items a ON a.inspection_id=r.inspection_id AND a.item_code=r.item_code """
_READING_FIELDS = f""", r.id AS reading_id,r.inspection_id,r.item_code,a.item_name,r.raw,r.unit,
    CAST(r.value AS text) AS value,CAST(r.converted AS text) AS converted,r.basis,r.instrument,
    r.sample,r.point,r.condition,r.measured_at,r.result AS reading_result,r.reason AS reading_reason,
    m.name AS measurer,COALESCE(i.details->>'检查水平', '') AS inspection_level,{_SOURCE_COLUMNS},
    COALESCE(i.details->>'送货数量', '') AS delivery_quantity,
    COALESCE(i.details->>'质量水平 A类', '') AS quality_level_a,
    COALESCE(i.details->>'质量水平 B类', '') AS quality_level_b,
    COALESCE(i.details->>'质量水平 C类', '') AS quality_level_c"""


def _count_query(detail, where, read, joins, params):
    # The response includes several many-to-one display joins. They cannot affect
    # cardinality, and the count needs only the tables referenced by filters.
    if not where and not read:
        column = "readings" if detail else "inspections"
        return f"SELECT sum({column})::bigint AS n FROM list_totals"
    sheets = " FROM inspections i"
    if "o" in joins:
        sheets += " JOIN objects o ON o.id=i.object_id"
    if "u" in joins:
        sheets += " JOIN users u ON u.id=i.inspector_id"
    if not detail:
        return "SELECT count(*) AS n" + sheets + " WHERE " + " AND ".join(where)

    items = ""
    if "a" in joins:
        items = " JOIN inspection_items a ON a.inspection_id=r.inspection_id AND a.item_code=r.item_code"
    # On short inspection-date windows, PostgreSQL can otherwise hash-join the
    # entire readings table. Count each candidate sheet via readings_sheet.
    since = params.get("from_date")
    until = params.get("to_date") or datetime.now(LOCAL)
    if "scope" in params or (since and until - since <= timedelta(days=180)):
        tests = " AND ".join(["r.inspection_id=i.id", *read])
        return f"""SELECT coalesce(sum(x.matches),0)::bigint AS n {sheets}
                  CROSS JOIN LATERAL (SELECT count(*) AS matches FROM readings r {items}
                    WHERE {tests}) x WHERE {" AND ".join(where)}"""
    return (
        "SELECT count(*) AS n"
        + sheets
        + " JOIN readings r ON r.inspection_id=i.id"
        + items
        + " WHERE "
        + " AND ".join(where + read)
    )


def _query(user, filters, detail):
    f = {k: _str(v) for k, v in filters.items() if _str(v)}
    params, where, read = {}, [], []
    joins = set()
    if user["scope"]:
        joins.add("o")
        params["scope"] = user["scope"]
        where.append("o.work_order=:scope")
    queue = f.get("queue")
    if queue in ("本人草稿", "mine"):
        where.append("i.status IN ('草稿','已退回') AND i.inspector_id=:uid")
        params["uid"] = user["id"]
    elif queue in ("待复核", "review"):
        where.append("i.status='待复核'")
    elif queue in ("异常", "exception"):
        where.append("i.result='不合格' AND i.status<>'已作废'")
    elif queue in ("待补录", "archive"):
        where.append("i.status='仅归档'")

    exact = {
        "status": "i.status",
        "result": "i.result",
        "release": "i.release",
        "revision": "i.revision",
        "kind": "o.kind",
        "item_code": "r.item_code",
        "control_class": "a.criteria->>'control_class'",
        "reading_result": "r.result",
    }
    matches = {
        "q": ("o.code", "o.serial_no", "i.no", "o.work_order", "o.supplier_batch"),
        "inspector": ("u.name", "u.username"),
        "batch": ("o.code", "o.supplier_batch"),
        "item": ("a.item_name", "r.item_code"),
        "source_ref": ("a.criteria->>'source_ref'",),
        "inspection_level": ("i.details->>'检查水平'",),
        "drawing": ("i.drawing",),
        "model": ("o.model",),
        "process": ("i.process",),
        "device": ("i.device",),
        "supplier": ("o.supplier",),
        "point": ("r.point",),
        "instrument": ("r.instrument",),
        "sample": ("r.sample",),
        "condition": ("r.condition",),
        "work_order": ("o.work_order",),
        "material": ("o.material",),
        "code": ("o.code", "o.serial_no"),
    }
    for key, column in exact.items():
        if key in f:
            joins.add(column.split(".")[0])
            params[key] = f[key]
            (read if column.startswith(("a.", "r.")) else where).append(f"{column}=:{key}")
    for key, columns in matches.items():
        if key in f:
            joins.update(c.split(".")[0] for c in columns)
            escaped = f[key].replace("!", "!!").replace("%", "!%").replace("_", "!_")
            params[key] = "%" + escaped + "%"
            group = read if columns[0].startswith(("a.", "r.")) else where
            group.append("(" + " OR ".join(f"{c} ILIKE :{key} ESCAPE '!'" for c in columns) + ")")
    for key, op in (("min", ">="), ("max", "<=")):
        if key in f:
            params[key] = _number(f[key], "实测值范围")
            read.append(f"r.value{op}:{key}")
    if "min" in params and "max" in params:
        _check(params["min"] <= params["max"], "实测下限不可大于上限")
    if "from" in f:
        params["from_date"] = _when(f["from"])
        where.append("i.inspected_at>=:from_date")
    if "to" in f:
        params["to_date"] = _when(f["to"])
        if len(f["to"]) == 10:
            params["to_date"] += timedelta(days=1)
            where.append("i.inspected_at<:to_date")
        else:
            where.append("i.inspected_at<=:to_date")

    selection, source = _LIST, _BASE
    if detail:
        selection += _READING_FIELDS
        source += _READING_JOIN + " JOIN users m ON m.id=r.measured_by "
    elif read:
        where.append(
            """EXISTS (SELECT 1 FROM readings r JOIN inspection_items a USING(inspection_id,item_code)
                     WHERE r.inspection_id=i.id AND """
            + " AND ".join(read)
            + ")"
        )
    counter = _count_query(detail, where, read, joins, params)
    if detail:
        where.extend(read)
    if where:
        source += " WHERE " + " AND ".join(where)
    order = "ASC" if f.get("order", "").lower() in ("asc", "ascend") else "DESC"
    columns = {
        "code": "o.code",
        "no": "i.no",
        "result": "i.result",
        "status": "i.status",
        "inspector": "u.name",
        "inspected_at": "i.inspected_at",
        "created_at": "i.created_at",
        "updated_at": "i.updated_at",
    }
    if detail:
        columns.update(value="r.value", measured_at="r.measured_at", item="a.item_name")
    col = columns.get(f.get("sort"), "i.id")
    # Explicit DESC NULLS LAST defeats a backwards B-tree scan on NOT NULL columns.
    sort = f" ORDER BY {col} {order}"
    if col == "r.value":
        sort += " NULLS LAST"
    if col != "i.id":
        sort += f",i.id {order}"
    if detail:
        sort += ",r.id ASC"
    return selection, source, sort, params, counter


def list_inspections(db, user, filters, detail=False):
    page = _int(filters.get("page", 1), "页码")
    size = _int(filters.get("size", 20), "每页数量", 1, 500)
    fields, source, sort, params, counter = _query(user, filters, detail)
    # Count and page use one MVCC snapshot. Keep the count even past the last page.
    result = rows(
        db,
        f"""SELECT t.n AS matched,p.* FROM ({counter}) t
        LEFT JOIN LATERAL (SELECT {fields} {source} {sort} LIMIT :lim OFFSET :offset) p
        ON true""",
        lim=size,
        offset=(page - 1) * size,
        **params,
    )
    total = result[0]["matched"]
    result = [row for row in result if row["id"] is not None]
    for row in result:
        del row["matched"]
    return {"items": result, "total": total, "page": page, "size": size}


def export_rows(db, user, filters, detail=True):
    """Yield every scoped match without a limit or loading it all into memory."""
    require(user, "supervisor", "engineer")
    fields, source, sort, params, _ = _query(user, filters, detail)
    query = text(f"SELECT {fields} {source} {sort}").execution_options(yield_per=1000)
    with db.execute(query, params) as result:
        for row in result.mappings():
            yield dict(row)


@router.get("/inspections")
def inspection_list(request: Request, db=DB, user=USER):
    """按 q、queue、status、result、drawing、revision、from、to 等条件分页查单。"""
    return list_inspections(db, user, request.query_params)


@router.get("/readings")
def reading_list(request: Request, db=DB, user=USER):
    """除检验单过滤条件外，可组合 item、point、sample、condition、instrument、min、max。"""
    return list_inspections(db, user, request.query_params, True)
