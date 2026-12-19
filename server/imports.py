"""Long-format inspection imports. Only confirm and archive write business data."""

import csv
import hashlib
import hmac
import io
import json
import re
import secrets
import zipfile
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from sqlalchemy.orm import Session

from .core import audit, current_user, execute, get_db, get_object, one, require, rows
from .files import link_file, store_file, validate_file
from .inspection import create_inspection, prepare_inspection

router = APIRouter(prefix="/imports", tags=["检验导入"])
VERSION = "motor-long/1.1"
# A preview belongs to this running service. A restart requires a fresh preview.
_SIGNING_KEY = secrets.token_bytes(32)
MAX_BYTES, MAX_ROWS, MAX_COLUMNS = 10 * 1024 * 1024, 10000, 64

# Each field has a preferred Chinese title and optional device-export aliases.
FIELDS = {
    "source": ("来源系统", "source", "System"),
    "run": ("设备流水", "设备流水号", "run", "RunID"),
    "key": ("业务行标识", "业务行号", "line_id", "LineID"),
    "code": ("对象编号", "内部码", "出厂编号", "code", "SerialNo"),
    "time": ("检验时间", "检验日期", "time", "TestTime"),
    "item": ("项目代码", "检验项目编码", "item", "TestItem"),
    "raw": ("实测值", "测量值", "原始值", "raw", "Value"),
    "unit": ("单位", "unit", "Unit"),
    "device": ("设备编号", "设备", "device", "BenchID"),
    "process": ("工序", "process", "Process"),
    "sample": ("样件号", "样本号", "sample"),
    "point": ("测点", "point"),
    "condition": ("工况", "condition"),
    "instrument": ("量具编号", "instrument"),
    "parent": ("原检验单号", "parent"),
    "reason": ("复检原因", "reason"),
}
REQUIRED = ("source", "run", "key", "code", "time", "item", "raw")
EXAMPLES = [
    (
        "转轴加工检验",
        "S-001",
        "磨削",
        [
            ("DIA_DE", "70.001", "mm"),
            ("DIA_NDE", "69.999", "mm"),
            ("RUNOUT", "0.012", "mm"),
            ("HARDNESS", "52", "HRC"),
            ("RA", "0.8", "μm"),
        ],
    ),
    (
        "轴承来料检验",
        "B-1208",
        "来料",
        [("ID", "70.000", "mm"), ("OD", "150.001", "mm"), ("DEFECT", "未见异常", "")],
    ),
    (
        "整机出厂试验",
        "M-001",
        "出厂",
        [
            ("R_UV", "0.36", "Ω"),
            ("R_VW", "0.35", "Ω"),
            ("R_WU", "0.36", "Ω"),
            ("IR", "300", "MΩ"),
            ("HV", "合格", ""),
            ("I0", "3.21", "A"),
            ("P0", "320", "W"),
            ("RPM", "1480", "r/min"),
            ("VIB", "1.2", "mm/s"),
        ],
    ),
    (
        "模拟试验台导出",
        "M-002",
        "出厂",
        [("R_UV", "0.35", "Ω"), ("I0", "3.12", "A"), ("RPM", "1480", "r/min")],
    ),
]


def _download(name, payload, mime):
    return Response(
        payload,
        media_type=mime,
        headers={
            "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name),
            "Cache-Control": "private, no-store",
        },
    )


def _csv(data):
    # Prefix risky values when exporting user-supplied cells for spreadsheet software.
    stream = io.StringIO(newline="")
    writer = csv.writer(stream)
    for row in data:
        writer.writerow(
            ["'" + str(c) if str(c).lstrip().startswith(("=", "+", "-", "@")) else c for c in row]
        )
    return stream.getvalue().encode("utf-8-sig")


@router.get("/examples/{index}")
def example(index: int, user: dict = Depends(current_user)):
    require(user, "inspector", "supervisor")
    if not 1 <= index <= 4:
        raise HTTPException(404, "样表不存在")
    name, code, process, metrics = EXAMPLES[index - 1]
    simulator = index == 4
    fields = list(FIELDS.values())[: 10 if simulator else len(FIELDS)]
    data = [[aliases[-1] if simulator else aliases[0] for aliases in fields]]
    for n, obj_code in enumerate([code, "M-004"] if simulator else [code]):
        for j, (item, value, unit) in enumerate(metrics, 1):
            data.append(
                [
                    "模拟试验台" if simulator else "检验样表",
                    f"DEMO-{index}0{n + 1}",
                    str(j),
                    obj_code,
                    f"2026-12-0{index} 09:0{n}:00",
                    item,
                    value,
                    unit,
                    f"EQ-0{index}",
                    process,
                ]
            )
    if simulator:
        return _download(name + ".csv", _csv(data), "text/csv")
    wb = Workbook()
    sheet = wb.active
    sheet.title = name
    sheet.freeze_panes = "A2"
    for row in data:
        sheet.append(row)
    for cell in sheet[1]:
        cell.fill = PatternFill("solid", fgColor="155BDB")
        cell.font = Font(color="FFFFFF", bold=True)
        cell.alignment = Alignment(horizontal="center")
        sheet.column_dimensions[get_column_letter(cell.column)].width = 24 if cell.column == 5 else 17
    sheet.row_dimensions[1].height = 27
    out = io.BytesIO()
    wb.save(out)
    return _download(
        name + ".xlsx", out.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )


def _string(value):
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.isoformat(" ")
    return str(value).strip()


def _read_tabular(content, suffix):
    if suffix == ".csv":
        try:
            text = content.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = content.decode("gb18030")
        reader = csv.reader(io.StringIO(text, newline=""), strict=True)
        line = 1
        for values in reader:
            yield line, list(map(_string, values)), []
            line = reader.line_num + 1
        return
    if suffix != ".xlsx":
        raise HTTPException(422, "只支持 .xlsx 或 .csv，请先转换旧版工作簿")
    with zipfile.ZipFile(io.BytesIO(content)) as z:
        if len(z.infolist()) > 512 or sum(info.file_size for info in z.infolist()) > 64 * 1024 * 1024:
            raise HTTPException(422, "工作簿解压后过大，请拆分")
    wb = load_workbook(io.BytesIO(content), read_only=True, data_only=False, keep_links=False)
    try:
        if len(wb.worksheets) != 1:
            raise HTTPException(422, "每次只导入一张工作表，请拆分工作簿，避免遗漏其他对象")
        sheet = wb.active
        if (sheet.max_column or 0) > MAX_COLUMNS or (sheet.max_row or 0) > MAX_ROWS + 1:
            raise HTTPException(422, "超出 64 列或 10,000 行，请清理空白格式或拆分文件")
        sheet.reset_dimensions()
        for line, values in enumerate(sheet.iter_rows(), 1):
            invalid = [i for i, c in enumerate(values) if c.data_type in ("e", "f")]
            yield line, [_string(c.value) for c in values], invalid
    finally:
        wb.close()


def _table(content, name):
    try:
        data = []
        for line, values, invalid in _read_tabular(content, Path(name).suffix.lower()):
            if line > MAX_ROWS + 1 or len(values) > MAX_COLUMNS:
                raise HTTPException(422, "超出 64 列或 10,000 行，请拆分文件")
            if any("\x00" in v or len(v) > 2000 for v in values):
                raise HTTPException(422, f"第 {line} 行含非法字符或单元格超过 2,000 字")
            if any(values) or line == 1:
                data.append((line, values, invalid))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(422, "文件无法解析，请检查格式、编码（UTF-8 或 GB18030）和加密状态") from exc
    if len(data) < 2:
        raise HTTPException(422, "请在首行填写列名，第二行起填写数据")
    _, headers, invalid = data.pop(0)
    if invalid or not all(headers) or len(set(headers)) != len(headers):
        raise HTTPException(422, "第 1 行列名不可为空、重复或含公式")
    return headers, data


def _mapping(headers, config):
    try:
        mapping = json.loads(config)
        if not isinstance(mapping, dict) or not all(
            k in FIELDS and (v in headers or v == "") for k, v in mapping.items()
        ):
            raise ValueError
    except (TypeError, ValueError) as exc:
        raise HTTPException(422, "列映射无效，请重新选择文件") from exc
    for field, aliases in FIELDS.items():
        matching = {s.casefold() for s in aliases}
        mapping.setdefault(field, next((h for h in headers if h.casefold() in matching), ""))
    return mapping


def _error(row, field, reason, conflict=False):
    row["state"] = "冲突" if conflict or row["state"] == "冲突" else "错误"
    row["errors"].append({"field": FIELDS[field][0] if field in FIELDS else field, "reason": reason})


def _hash(obj):
    return hashlib.sha256(
        json.dumps(obj, ensure_ascii=False, sort_keys=True, default=str).encode()
    ).hexdigest()


def _parse(headers, data, mapping):
    results = []
    groups = defaultdict(list)
    seen = {}
    for key, header in mapping.items():
        if key in REQUIRED and not header:
            results.append(
                {
                    "line": 1,
                    "state": "错误",
                    "errors": [{"field": FIELDS[key][0], "reason": "请先映射必填列"}],
                }
            )
        elif header and list(mapping.values()).count(header) > 1:
            results.append(
                {
                    "line": 1,
                    "state": "错误",
                    "errors": [{"field": FIELDS[key][0], "reason": "同一列不能重复映射"}],
                }
            )
    if results:
        return results, groups
    for line, values, bad in data:
        cells = dict(zip(headers, values))
        row = {key: cells.get(label, "") for key, label in mapping.items()}
        row.update(line=line, state="新增", errors=[])
        results.append(row)
        if len(values) > len(headers) and any(values[len(headers) :]):
            _error(row, "列数", "存在无表头的数据")
        for index in bad:
            _error(
                row,
                headers[index] if index < len(headers) else "单元格",
                "公式或错误值，请粘贴为数值后导入",
            )
        for key in REQUIRED:
            if not row[key]:
                _error(row, key, "此项必填")
            elif key != "raw" and len(row[key]) > 128:
                _error(row, key, "最多 128 字")
        if row["time"]:
            try:
                row["time"] = datetime.fromisoformat(row["time"]).isoformat(" ")
            except ValueError:
                _error(row, "time", "请填写 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss")
        if bool(row["parent"]) != bool(row["reason"]):
            _error(row, "parent", "复检请同时填写原检验单号与复检原因")
        identity = row["source"], row["run"], row["key"]
        if identity in seen:
            _error(row, "key", f"与第 {seen[identity]} 行的来源系统、设备流水和业务行标识重复")
        seen[identity] = line
        groups[row["source"], row["run"], row["code"]].append(row)
    return results, groups


def _previous(db, groups):
    pairs = [{"s": s, "r": r} for s, r in {(s, r) for s, r, _ in groups}]
    old = rows(
        db,
        """SELECT x.source,x.device_run,x.line_key,x.digest,x.inspection_id,
                             i.no,i.object_id,i.inspector_id,i.status,i.template_id,o.work_order
                      FROM import_rows x JOIN inspections i ON i.id=x.inspection_id
                      JOIN objects o ON o.id=i.object_id
                      JOIN jsonb_to_recordset(CAST(:pairs AS jsonb)) AS k(s text,r text)
                        ON x.source=k.s AND x.device_run=k.r
                      WHERE NOT x.duplicate AND x.device_run<>''""",
        pairs=json.dumps(pairs),
    )
    return {(r["source"], r["device_run"], r["line_key"]): r for r in old}


def _inspection_error(group, reason):
    """Translate the validation index within a sheet back to its original file line."""
    match = re.match(r"^第\s*(\d+)\s*行[：: ]*", reason)
    row = group[int(match[1]) - 1] if match and 0 < int(match[1]) <= len(group) else group[0]
    reason = reason[match.end() :] if match else reason
    field = next(
        (
            key
            for token, key in (
                ("单位", "unit"),
                ("测点", "point"),
                ("未测", "raw"),
                ("不适用", "raw"),
                ("项目", "item"),
                ("样件", "sample"),
                ("抽样数", "sample"),
                ("模板", "模板"),
                ("复检", "parent"),
            )
            if token in reason
        ),
        "raw",
    )
    _error(row, field, reason)


def _prepare(db, user, groups, template_id):
    """One original sheet may contain many motors. One run on each motor is one inspection."""
    existing = _previous(db, groups)
    taken = {(s, run, r["object_id"]) for (s, run, _), r in existing.items()}
    prepared = []
    sealed = []
    identifiers = {}
    incomplete = []
    for (source, run, code), group in groups.items():
        first = group[0]
        if not code:
            continue
        try:
            obj = get_object(db, user, code)
        except HTTPException as exc:
            for row in group:
                _error(row, "code", exc.detail)
            continue
        identity = (source, run, obj["id"])
        if identity in identifiers:
            _error(first, "code", f"与第 {identifiers[identity]} 行为同一对象，请统一内部码或出厂编号")
            continue
        identifiers[identity] = first["line"]
        old = []
        line_keys = _hash([r["key"] for r in group])
        for row in group:
            # Reordering or dropping measurements can change the meaning of repeated readings.
            row["digest"] = _hash([line_keys, {k: row[k] for k in FIELDS}])
            previous = existing.get((source, run, row["key"]))
            if previous:
                if (
                    (user["scope"] and previous["work_order"] != user["scope"])
                    or previous["digest"] != row["digest"]
                    or (template_id and previous["template_id"] != template_id)
                ):
                    _error(row, "run", "同一来源、流水和业务行已导入，内容发生变化。复检请另用新流水", True)
                else:
                    old.append(previous)
            elif (source, run, obj["id"]) in taken:
                _error(row, "key", "该对象的原流水已入库，不能追加项目。复检请另用新流水", True)
            for key in ("time", "device", "process", "parent", "reason"):
                if row[key] != first[key]:
                    _error(row, key, f"同一对象同一流水请与第 {first['line']} 行保持一致")
        if any(r["errors"] for r in group):
            continue
        if old:
            if len(old) != len(group) or len({o["inspection_id"] for o in old}) > 1:
                _error(first, "key", "原流水仅有部分匹配，请核对原表", True)
                continue
            for row in group:
                row.update(state="重复", no=old[0]["no"])
            if old[0]["status"] not in ("草稿", "已退回") or (
                user["role"] == "inspector" and old[0]["inspector_id"] != user["id"]
            ):
                sealed.append(first)
            previous = dict(id=old[0]["inspection_id"], no=old[0]["no"], template_id=old[0]["template_id"])
            prepared.append((group, None, previous))
            continue
        # A sample identifier is a label, not an ordinal. For legacy input with
        # no sample column, retain the single-sample convention. Never silently
        # merge an unlabeled row into an explicitly labeled sample.
        samples = {r["sample"] for r in group}
        if "" in samples and len(samples) > 1:
            for row in group:
                if not row["sample"]:
                    _error(row, "sample", "同一检验单已存在样件号，请补齐本行样件号")
            continue
        parent_id = None
        if first["parent"]:
            parent = one(
                db,
                "SELECT id FROM inspections WHERE no=:no AND object_id=:oid",
                no=first["parent"],
                oid=obj["id"],
            )
            if not parent:
                _error(first, "parent", "原检验单不存在或不属于该对象")
                continue
            parent_id = parent["id"]
        payload = dict(
            code=code,
            process=first["process"],
            device=first["device"],
            inspected_at=first["time"],
            template_id=template_id,
            parent_id=parent_id,
            reason=first["reason"],
            details={
                "来源系统": source,
                "设备流水": run,
                "解析版本": VERSION,
                "原表行号": ", ".join(str(r["line"]) for r in group),
                "抽样数": len(samples),
            },
            readings=[
                dict(
                    item_code=r["item"],
                    raw=r["raw"],
                    unit=r["unit"],
                    sample=r["sample"] or "1",
                    point=r["point"],
                    condition=r["condition"],
                    instrument=r["instrument"],
                    measured_at=r["time"],
                )
                for r in group
            ],
        )
        try:
            check = prepare_inspection(db, user, payload)
        except HTTPException as exc:
            _inspection_error(group, str(exc.detail))
            continue
        snapshot = check["snapshot"]
        for row in group:
            row.update(
                template=f"{snapshot['name']} V{snapshot['version']}",
                result=check["result"],
                sample_count=len(samples),
            )
        if check["issues"]:
            incomplete.append(((source, run), group, check["issues"]))
            continue
        payload["template_id"] = snapshot["id"]
        prepared.append((group, payload, None))
    # A bad object code can strand a measurement outside its original group.
    # Report the bad source row first, avoiding secondary "missing" errors.
    malformed = {(s, run) for (s, run, _), group in groups.items() if any(r["errors"] for r in group)}
    for key, group, issues in incomplete:
        if key not in malformed:
            for reason in issues:
                _inspection_error(group, reason)
    if any(payload for _, payload, _ in prepared):
        for first in sealed:
            _error(first, "run", "重复单据不可追加附件，请把本次新增的流水拆为独立文件", True)
    return prepared


def _open_batch(db, user, file, content, archive_key=None):
    file_id = store_file(db, user, file.filename, content)
    batch_no = datetime.now().strftime("DR-%Y%m%d-") + secrets.token_hex(5).upper()
    return one(
        db,
        """INSERT INTO imports(batch_no,file_id,created_by,parser_version,kind,archive_key)
                      VALUES(:batch_no,:fid,:uid,:version,:kind,:key) RETURNING id,batch_no,file_id""",
        batch_no=batch_no,
        fid=file_id,
        uid=user["id"],
        version=VERSION,
        kind="历史归档" if archive_key else "检验导入",
        key=archive_key,
    )


def _save(db, user, file, content, prepared):
    created = sum(payload is not None for _, payload, _ in prepared)
    result = {"created": created, "duplicates": len(prepared) - created, "records": []}
    batch = _open_batch(db, user, file, content) if created else None
    all_lines = []
    for group, payload, previous in prepared:
        if payload:
            payload["details"]["导入批次"] = batch["batch_no"]
            record = create_inspection(db, user, payload)
        else:
            record = previous
        result["records"].append({"id": record["id"], "no": record["no"], "code": group[0]["code"]})
        if batch:
            if previous:
                locked = one(
                    db,
                    "SELECT status,inspector_id FROM inspections WHERE id=:id FOR UPDATE",
                    id=record["id"],
                )
                if locked["status"] not in ("草稿", "已退回") or (
                    user["role"] == "inspector" and locked["inspector_id"] != user["id"]
                ):
                    raise HTTPException(409, "重复单据状态已变化，请将新增流水拆为独立文件")
            link_file(db, batch["file_id"], record["id"])
            all_lines.extend(
                dict(
                    line=r["line"],
                    ins=record["id"],
                    src=r["source"],
                    run=r["run"],
                    key=r["key"],
                    digest=r["digest"],
                    dup=bool(previous),
                )
                for r in group
            )
    if batch:
        execute(
            db,
            """INSERT INTO import_rows(import_id,row_no,inspection_id,source,device_run,line_key,digest,duplicate)
                       SELECT :batch,line,ins,src,run,key,digest,dup
                       FROM jsonb_to_recordset(CAST(:lines AS jsonb)) AS r(
                         line int, ins int, src text, run text, key text, digest text, dup boolean)""",
            batch=batch["id"],
            lines=json.dumps(all_lines),
        )
        result.update(batch)
        audit(
            db,
            user,
            "确认导入",
            batch["batch_no"],
            after={**batch, "行数": len(all_lines), "新增": created},
        )
    return result


def _content(file, limit=MAX_BYTES):
    data = file.file.read(limit + 1)
    if not data or len(data) > limit or not file.filename:
        raise HTTPException(422, f"请选择非空文件，大小不超过 {limit // 1024 // 1024} MB")
    validate_file(file.filename, data)
    return data


@router.post("/archive")
def archive(
    file: UploadFile = File(),
    code: str = Form(),
    date: date = Form(),
    type: str = Form(),
    source: str = Form(),
    db: Session = Depends(get_db),
    user: dict = Depends(current_user),
):
    require(user, "inspector", "supervisor")
    obj = get_object(db, user, code)
    if not all(0 < len(s.strip()) <= 120 and "\x00" not in s for s in (type, source)):
        raise HTTPException(422, "请填写检验类型与原件来源，限 120 字")
    data = _content(file, 20 * 1024 * 1024)
    key = _hash([obj["id"], date, type.strip(), source.strip(), hashlib.sha256(data).hexdigest()])
    execute(db, "SELECT pg_advisory_xact_lock(54192001)")
    old = one(
        db,
        """SELECT i.id,i.no,b.batch_no,b.file_id FROM imports b
                   JOIN import_rows r ON b.id=r.import_id JOIN inspections i ON i.id=r.inspection_id
                   WHERE b.archive_key=:key""",
        key=key,
    )
    if old:
        return {**old, "duplicate": True}
    batch = _open_batch(db, user, file, data, key)
    record = create_inspection(
        db,
        user,
        {
            "code": code,
            "archive": True,
            "inspected_at": date.isoformat(),
            "details": {"类型": type.strip(), "来源": source.strip(), "导入批次": batch["batch_no"]},
        },
    )
    link_file(db, batch["file_id"], record["id"])
    execute(
        db,
        """INSERT INTO import_rows(import_id,row_no,inspection_id,source,device_run,line_key,digest)
                   VALUES(:bid,1,:iid,:source,'','',:key)""",
        bid=batch["id"],
        iid=record["id"],
        source=source.strip(),
        key=key,
    )
    audit(db, user, "归档原件", batch["batch_no"], after={**batch, "检验单": record["no"]})
    return {**batch, "id": record["id"], "no": record["no"], "duplicate": False}


@router.post("/{stage}")
def transfer(
    stage: str,
    file: UploadFile = File(),
    mapping: str = Form("{}"),
    template_id: int | None = Form(None),
    token: str = Form(""),
    db: Session = Depends(get_db),
    user: dict = Depends(current_user),
):
    require(user, "inspector", "supervisor")
    if stage not in ("preview", "errors", "confirm"):
        raise HTTPException(404, "未知的导入操作")
    content = _content(file)
    headers, data = _table(content, file.filename)
    fields = _mapping(headers, mapping)
    if stage == "confirm":
        # Serialize non-interactive commits. The unique index is the final concurrency safeguard.
        execute(db, "SELECT pg_advisory_xact_lock(54192001)")
    result, groups = _parse(headers, data, fields)
    prepared = _prepare(db, user, groups, template_id)
    invalid = [r for r in result if r["errors"]]
    if stage == "errors":
        report = [["原表行号", "错误字段", "原因", *headers]]
        source = {n: values for n, values, _ in data}
        for row in invalid:
            for err in row["errors"]:
                report.append([row["line"], err["field"], err["reason"], *source.get(row["line"], [])])
        return _download("导入错误明细.csv", _csv(report), "text/csv")
    # Bind the preview to every resolved version, including duplicates. Retrying
    # a successful confirmation still has the same version sequence.
    versions = [(p or old)["template_id"] for _, p, old in prepared]
    created = sum(p is not None for _, p, _ in prepared)
    sign = _hash(
        [
            user["id"],
            user["scope"],
            VERSION,
            hashlib.sha256(content).hexdigest(),
            file.filename,
            fields,
            template_id,
            versions,
        ]
    )
    proof = hmac.digest(_SIGNING_KEY, sign.encode(), "sha256").hex()
    if stage == "confirm":
        if invalid:
            raise HTTPException(409, "存在错误行或内容冲突，整表未写入，请重新校验")
        if not token or not secrets.compare_digest(token.encode(), proof.encode()):
            raise HTTPException(409, "文件、列映射或匹配模板发生变化，请重新预览")
        return _save(db, user, file, content, prepared)
    return {
        "headers": headers,
        "mapping": fields,
        "labels": {k: aliases[0] for k, aliases in FIELDS.items()},
        "required": REQUIRED,
        "rows": result,
        "total": len(data),
        "errors": len(invalid),
        "created": created,
        "duplicates": len(prepared) - created,
        "token": proof if not invalid else "",
        "parser_version": VERSION,
    }


@router.get("")
def history(page: int = 1, db: Session = Depends(get_db), user: dict = Depends(current_user)):
    require(user, "inspector", "supervisor")
    # A complete batch includes every object in its original file. Never show a partial history.
    data = rows(
        db,
        """SELECT b.id,b.batch_no,b.file_id,b.created_at,b.kind,b.parser_version,
                         f.name,u.name AS uploader,count(*) AS line_count,count(DISTINCT i.id) AS record_count
                       FROM imports b JOIN files f ON f.id=b.file_id JOIN users u ON u.id=b.created_by
                       JOIN import_rows x ON x.import_id=b.id JOIN inspections i ON i.id=x.inspection_id
                       JOIN objects o ON o.id=i.object_id
                       GROUP BY b.id,f.id,u.id HAVING :scope='' OR bool_and(o.work_order=:scope)
                       ORDER BY b.created_at DESC LIMIT 21 OFFSET :skip""",
        scope=user["scope"],
        skip=max(0, page - 1) * 20,
    )
    return {"items": data[:20], "more": len(data) > 20}


@router.get("/{batch_id}")
def batch_detail(batch_id: int, db: Session = Depends(get_db), user: dict = Depends(current_user)):
    require(user, "inspector", "supervisor")
    data = rows(
        db,
        """SELECT x.row_no,x.source,x.device_run,x.line_key,x.duplicate,i.id,i.no,i.status,
                        o.code,o.work_order FROM import_rows x JOIN inspections i ON i.id=x.inspection_id
                        JOIN objects o ON o.id=i.object_id WHERE x.import_id=:id ORDER BY x.row_no""",
        id=batch_id,
    )
    if not data or (user["scope"] and any(r["work_order"] != user["scope"] for r in data)):
        raise HTTPException(404, "批次不存在或无权查看")
    return data
