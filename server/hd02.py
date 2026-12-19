"""Read legacy HD/JL-ZL-02 blank forms. No database writes or formula evaluation."""

import hashlib
import io
import json
import re
import struct
from collections import Counter

import olefile
import xlrd
from fastapi import APIRouter, Depends, HTTPException, UploadFile

from .core import DATA, current_user, require

router = APIRouter(prefix="/hd02", tags=["部件原表映射"])
CATALOG = DATA / "hd02-mapping.json"
MAX_FILE = 2 * 1024 * 1024
FORM = "HD/JL-ZL-02"
LEVEL = re.compile(r"[（(]([ABC])[）)]$")
UNITS = ("HRC", "mm/s2", "um/s", "Db", "mm")
BLANK_HEADER = (
    "检测日期:产品类型:供应商:加工工序:送货数量:.",
    "型号:图号:检查水平:抽样数量:质量水平:A类B类C类.",
)


class FormError(ValueError):
    pass


def _check(ok, reason):
    if not ok:
        raise FormError(reason)


def _verify_container(content):
    _check(0 < len(content) <= MAX_FILE, "文件为空或超过 2 MB")
    _check(content.startswith(olefile.MAGIC), "请选择 Excel 97–2003 格式的 .xls 原表")
    with olefile.OleFileIO(io.BytesIO(content)) as ole:
        streams = ole.listdir()
        allowed = {"Workbook", "\x05DocumentSummaryInformation", "\x05SummaryInformation", "\x01CompObj"}
        _check(
            ["Workbook"] in streams and all(len(x) == 1 and x[0] in allowed for x in streams),
            "只支持无宏、无嵌入文件的标准工作簿",
        )
        data = ole.openstream("Workbook").read()
    # xlrd exposes a formula's cached value. Reject formula records before reading any labels.
    offset = tabs = 0
    while offset + 4 <= len(data):
        tag, size = struct.unpack_from("<HH", data, offset)
        offset += 4
        _check(offset + size <= len(data), "工作簿记录不完整")
        _check(
            tag not in {0x0006, 0x0206, 0x0406, 0x0221, 0x04BC, 0x002F, 0x00D3},
            "请提供无公式、无宏、未加密的空白记录表",
        )
        if tag == 0x0085:  # BOUNDSHEET
            tabs += 1
            _check(
                tabs <= 64 and size >= 8 and data[offset + 4 : offset + 6] == b"\0\0",
                "仅支持最多 64 张可见普通工作表",
            )
        offset += size
    _check(tabs, "没有可识别的工作表")


def _plain(value):
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def _flat(value):
    return "".join(value.split()).replace("：", ":")


def _read_sheet(sheet):
    name = sheet.name
    _check(10 <= sheet.nrows <= 300 and 9 <= sheet.ncols <= 32, f"{name} · 行列范围不符合部件表")

    def cell(row, col):
        if col >= sheet.row_len(row):
            return ""
        return _plain(sheet.cell_value(row, col))

    def merged(row, col):
        for start, end, left, right in sheet.merged_cells:
            if left == col and start <= row < end:
                return cell(start, col), start
        return cell(row, col), row

    _check(
        cell(0, 0) == "部件通用检验记录表" and _flat(cell(1, 0)) == f"编号:{FORM}",
        f"{name} · 表名或表单编号不符，请选择 {FORM}",
    )
    _check(
        tuple(_flat(cell(r, 0)) for r in (2, 3)) == BLANK_HEADER,
        f"{name} · 表头已填写或格式不同，仅支持空白原表",
    )
    _check(
        [cell(4, c) for c in (0, 1, 2, 3, 8)] == ["序号", "检测项目", "要求/规格", "实测值", "判定"]
        and [cell(5, c) for c in range(3, 8)] == list("12345"),
        f"{name} · 第 5、6 行应为原始表头和 1 至 5 号样件列",
    )
    end = next((r for r in range(6, sheet.nrows) if cell(r, 0).startswith("检验结论")), None)
    _check(end is not None and end + 3 < sheet.nrows, f"{name} · 缺少检验结论或表尾说明")
    _check(
        (_flat(cell(end, 0)), _flat(cell(end, 7)), _flat(cell(end + 1, 7)))
        == ("检验结论:", "检验员:", "审核:"),
        f"{name} · 结论或签字栏已有内容，不能提取为空表",
    )
    for r in range(sheet.nrows):
        for c in range(sheet.row_len(r)):
            if not cell(r, c):
                continue
            expected = (
                (r < 4 and c == 0)
                or (r == 4 and c in (0, 1, 2, 3, 8))
                or (r == 5 and 3 <= c <= 7)
                or (6 <= r < end and c < 3)
                or (r == end and c in (0, 7))
                or (r == end + 1 and c == 7)
                or (r in (end + 2, end + 3) and c == 0)
            )
            _check(expected, f"{name} · {xlrd.cellname(r, c)} 有实测、判定或附加内容，请使用空白原表")
    note = "".join(cell(r, 0) for r in (end + 2, end + 3))
    _check(note.startswith("注") and len(note) <= 1000, f"{name} · 需核实表尾注记")
    items, references, warnings = [], [], []
    last = 0
    for r in range(6, end):
        sequence, _ = merged(r, 0)
        label, anchor = merged(r, 1)
        spec, spec_anchor = merged(r, 2)
        row = r + 1
        if not label:
            _check(not spec, f"{name} · C{row} 只有规格，没有对应的检测项目")
            continue
        if _flat(label).startswith("产品标准:"):
            references.append(f"B{row} · {label}")
            continue
        _check(
            len(label) <= 300 and len(spec) <= 2000 and len(sequence) < 80,
            f"{name} · 第 {row} 行项目或规格过长",
        )
        if sequence.isdecimal():
            if last and int(sequence) != last + 1:
                warnings.append(f"第 {row} 行序号从 {last} 跳到 {sequence}，保留原序号。")
            last = int(sequence)
        level = LEVEL.search(label)
        control = level[1] if level else ""
        title = LEVEL.sub("", label).strip()
        unit = next((u for u in UNITS if u in title), "")
        # References use the physical source row, including inherited merged cells.
        ref = f"{FORM} · {name} · B{row}"
        if anchor != r:
            ref += f"（合并自 B{anchor + 1}）"
        if spec:
            ref += f" / C{spec_anchor + 1}"
        if sequence:
            ref += " · " + ("序号 " if sequence.isdecimal() else "") + sequence
        items.append(
            dict(
                row=row,
                sequence=sequence,
                original=label,
                name=title,
                code=f"HD02-{name}-R{row:03}",
                unit=unit,
                requirement=spec,
                control_class=control,
                source_ref=ref,
                required=control == "A" and "A类:控制项必须全检并全部记录" in _flat(note),
            )
        )
    counts = Counter(item["name"] for item in items)
    for title, count in counts.items():
        if count > 1:
            places = "、".join("B" + str(i["row"]) for i in items if i["name"] == title)
            warnings.append(f"「{title}」见 {places}，已分配独立项目码，请核对测点。")
    return dict(name=name, items=items, references=references, note=note, warnings=warnings)


def parse_blank(content):
    """Extract field definitions only. A complete workbook must validate before any preview."""
    try:
        _verify_container(content)
        book = xlrd.open_workbook(
            file_contents=content,
            formatting_info=True,
            on_demand=True,
            ragged_rows=True,
            logfile=io.StringIO(),
        )
        try:
            _check(book.biff_version == 80, "请使用 Excel 97–2003 格式的原表")
            sheets = [_read_sheet(sheet) for sheet in book.sheets()]
        finally:
            book.release_resources()
    except FormError:
        raise
    except Exception as exc:
        raise FormError("无法解析原表，请检查文件是否完整、未加密且符合格式") from exc
    rows = [item for s in sheets for item in s["items"]]
    _check(len(rows) <= 3000, "单个文件最多支持 3000 个检验项目")
    return dict(
        form=FORM,
        sha256=hashlib.sha256(content).hexdigest(),
        version=1,
        sheets=sheets,
        item_count=len(rows),
        populated=sum(bool(s["items"]) for s in sheets),
        levels=dict(Counter(i["control_class"] or "未标" for i in rows)),
    )


@router.get("/catalog")
def catalog(user=Depends(current_user)):
    """当前文件卷上显式配置的原表字段映射，空白部署默认无数据。"""
    require(user, "supervisor")
    if not CATALOG.exists():
        return None
    try:
        return json.loads(CATALOG.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise HTTPException(503, "本机映射文件暂时不可用，可另选空白原表") from exc


@router.post("/preview")
def preview(file: UploadFile, user=Depends(current_user)):
    """从空白部件原表提取候选项目。只读预览，不写入数据库或保存原件。"""
    require(user, "supervisor")
    if not (file.filename or "").lower().endswith(".xls"):
        raise HTTPException(422, "请选择 .xls 格式的 HD/JL-ZL-02 空白原表")
    try:
        return parse_blank(file.file.read(MAX_FILE + 1))
    except FormError as exc:
        raise HTTPException(422, str(exc)) from exc
