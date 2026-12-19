"""The private workbook is optional and never bundled with application code."""

import hashlib
import os
import re
from collections import Counter
from pathlib import Path
from uuid import uuid4

import pytest
import xlrd

from server import hd02
from server.core import one


class FormSheet:
    """In-memory cell fixture, without generating a binary spreadsheet."""

    name = "示例"
    nrows, ncols = 14, 9
    merged_cells = [(6, 8, 1, 2), (8, 10, 2, 3)]

    def __init__(self):
        self.cells = [
            ["部件通用检验记录表"],
            ["编号：HD/JL-ZL-02"],
            [hd02.BLANK_HEADER[0]],
            [hd02.BLANK_HEADER[1]],
            ["序号", "检测项目", "要求/规格", "实测值", "", "", "", "", "判定"],
            ["", "", "", 1, 2, 3, 4, 5],
            [1, "尺寸（A）", "说明一"],
            [2, "", "说明二"],
            [4, "A/B 信号", "合并说明"],
            [5, "间距(A×B)"],
            ["检验结论：", "", "", "", "", "", "", "检验员:"],
            ["", "", "", "", "", "", "", "审核:"],
            ["注：A类：控制项必须全检并全"],
            ["部记录"],
        ]

    def cell_value(self, row, col):
        return self.cells[row][col]

    def row_len(self, row):
        return len(self.cells[row])


def test_empty_form_merged_and_no_filled_results():
    s = FormSheet()
    data = hd02._read_sheet(s)
    items = data["items"]
    assert len(set(x["code"] for x in items)) == 4
    assert [x["control_class"] for x in items] == ["A", "A", "", ""]
    assert [x["required"] for x in items] == [True, True, False, False]
    assert [x["requirement"] for x in items] == ["说明一", "说明二", "合并说明", "合并说明"]
    assert len(data["warnings"]) == 2
    for value in [0, "合格", "未测"]:
        s.cells[6] = [1, "尺寸（A）", "", value]
        with pytest.raises(hd02.FormError, match="D7"):
            hd02._read_sheet(s)
    s = FormSheet()
    s.cells[2][0] += "2026-01-01"
    with pytest.raises(hd02.FormError, match="表头"):
        hd02._read_sheet(s)


def test_catalog_permissions_and_invalid_files(client, login, monkeypatch, tmp_path):
    monkeypatch.setattr(hd02, "CATALOG", tmp_path / "mapping.json")
    assert client.get("/api/hd02/catalog").json() is None

    def upload(body, name="test.xls"):
        return client.post("/api/hd02/preview", files={"file": (name, body)})

    assert upload(b"wrong").status_code == 422
    assert upload(b"fake", "wrong.xlsx").status_code == 422
    assert upload(b"0" * (hd02.MAX_FILE + 1)).status_code == 422
    login("inspector")
    assert client.get("/api/hd02/catalog").status_code == 403
    assert upload(b"wrong").status_code == 403
    assert not hd02.CATALOG.exists()


def test_batch_requires_explicit_count(client):
    suffix = uuid4().hex[:10]
    template = dict(
        name="测试批次" + suffix,
        process=suffix,
        kind="轴承",
        items=[
            dict(code="TEST", name="测试项目", type="number", min="0", source_ref="HD/JL-ZL-02 · 示例 · B7")
        ],
    )
    tid = client.post("/api/templates", json=template).json()["id"]
    assert client.post(f"/api/templates/{tid}/publish").is_success
    body = dict(code="B-1208", process=suffix, readings=[dict(item_code="TEST", sample="1", raw="0")])
    sheet = client.post("/api/inspections", json=body).json()
    path = "/api/inspections/" + str(sheet["id"])
    assert "抽样数" not in sheet["details"] and sheet["result"] == "待判定"
    assert client.post(path + "/submit").status_code == 422
    assert client.put(path, json={**body, "details": {"抽样数": 1}}).is_success
    assert client.post(path + "/submit").is_success


@pytest.mark.skipif(not os.getenv("HD02_SOURCE"), reason="使用 HD02_SOURCE 指定原始空表做对照")
def test_private_reference_workbook(client, login, db):
    login("supervisor")
    payload = Path(os.environ["HD02_SOURCE"]).read_bytes()
    counts = "SELECT (SELECT count(*) FROM templates) n, (SELECT count(*) FROM inspections) i, (SELECT count(*) FROM files) f"
    before = one(db, counts)
    r = client.post("/api/hd02/preview", files={"file": ("reference.xls", payload)})
    assert r.is_success, r.text[:300]
    data = r.json()
    assert data["sha256"] == hashlib.sha256(payload).hexdigest()
    sheets = {s["name"]: s for s in data["sheets"]}
    # Derive expectations from the local reference without publishing its labels or row counts.
    book = xlrd.open_workbook(file_contents=payload, formatting_info=True)
    assert list(sheets) == book.sheet_names()
    levels, codes = Counter(), set()
    for tab in book.sheets():
        actual = sheets[tab.name]
        expanded = [list(tab.row_values(row)) for row in range(tab.nrows)]
        for top, bottom, left, right in tab.merged_cells:
            if right - left == 1:
                for row in range(top + 1, bottom):
                    expanded[row][left] = expanded[top][left]
        end = next(i for i, row in enumerate(expanded) if str(row[0]).startswith("检验结论"))
        expected = {}
        for row_number, row in enumerate(expanded[6:end], 7):
            label = str(row[1]).strip()
            if label.startswith("产品标准"):
                assert any(ref.startswith(f"B{row_number} ") for ref in actual["references"])
            elif label:
                expected[row_number] = (label, str(row[2]).strip())
        assert [item["row"] for item in actual["items"]] == list(expected)
        for item in actual["items"]:
            label, spec = expected[item["row"]]
            assert (item["original"], item["requirement"]) == (label, spec)
            assert f"· B{item['row']}" in item["source_ref"]
            level = re.search(r"[(（]([ABC])[)）]$", label)
            assert item["control_class"] == (level[1] if level else "")
            levels[item["control_class"] or "未标"] += 1
            assert item["code"] not in codes
            codes.add(item["code"])
    assert data["populated"] == sum(bool(s["items"]) for s in sheets.values())
    assert data["item_count"] == len(codes) > 0
    assert data["levels"] == dict(levels)
    assert one(db, counts) == before
