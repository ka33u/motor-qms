"""Measure real CSV imports against the isolated A08 server started by acceptance_ops."""

import csv
import io
import math
import re
import time
from uuid import uuid4

import httpx

SOURCE = "A08-隔离压测"


def _check(condition, message):
    if not condition:
        raise ValueError(message)


def _population(client):
    """samples.generate creates contiguous codes. Probe by index, even at millions of objects."""
    low, high = 0, 1000
    probe = high
    while low < high:
        code = f"LOAD-M-{probe}"
        response = client.get("objects/by-code", params={"code": code})
        if response.status_code == 404:
            high = probe - 1
        else:
            obj = response.raise_for_status().json()
            _check(
                obj["code"] == code and obj["kind"] == "整机" and obj["source"] == "性能样本",
                f"{code} 不是隔离性能样本",
            )
            low = probe
        probe = (low + high + 1) // 2
    _check(low, "未找到 LOAD-M-1，请先生成隔离性能样本")
    return low


def _batch(run_id, index, rows, population):
    """Two measurements per test, except for the last test when rows is odd."""
    stream = io.StringIO(newline="")
    writer = csv.writer(stream)
    writer.writerow(
        ["来源系统", "设备流水", "业务行标识", "对象编号", "检验时间", "项目代码", "实测值", "单位"]
    )
    expected = []
    for n in range(rows):
        sheet, position = divmod(n, 2)
        run = f"{run_id}-{index:03d}-{sheet:04d}"
        motor = (index * ((rows + 1) // 2) + sheet) % population + 1
        code = f"LOAD-M-{motor}"
        item = ("R_UV", "R_VW")[position]
        raw = f"0.{230 + (n + index) % 17:03d}"
        writer.writerow([SOURCE, run, item, code, "2026-10-01 08:00:00", item, raw, "Ω"])
        expected.append((run, code, item, raw))
    content = stream.getvalue().encode("utf-8-sig")
    _check(len(content) <= 10 * 1024 * 1024, "CSV 超出 10 MB 导入限制")
    return content, expected


def _stats(seconds):
    # Same nearest-rank convention as acceptance_ops.percentile.
    ordered = sorted(seconds)

    def ms(rank):
        if not ordered:
            return None
        return round(ordered[math.ceil(len(ordered) * rank / 100) - 1] * 1000, 2)

    return {"count": len(ordered), "p50_ms": ms(50), "p95_ms": ms(95), "max_ms": ms(100)}


def _verify(client, saved, expected, content):
    """Check every original row's link and sample the first/last persisted documents outside timing."""
    lines = client.get(f"imports/{saved['id']}").raise_for_status().json()
    _check(len(lines) == len(expected), "原表追溯行数不符")
    docs = saved["records"]
    for n, (line, (run, code, item, _)) in enumerate(zip(lines, expected)):
        _check(
            (line["row_no"], line["id"], line["device_run"], line["code"], line["line_key"])
            == (n + 2, docs[n // 2]["id"], run, code, item)
            and not line["duplicate"]
            and line["status"] == "草稿",
            f"原表第 {n + 2} 行关联错误",
        )
    for i in sorted({0, len(docs) - 1}):
        doc = client.get(f"inspections/{docs[i]['id']}").raise_for_status().json()
        values = expected[2 * i : 2 * i + 2]
        _check(
            doc["details"]["设备流水"] == values[0][0]
            and doc["details"]["导入批次"] == saved["batch_no"]
            and doc["code"] == values[0][1]
            and doc["result"] == "待判定"
            and doc["release"] == "未放行"
            and [(r["item_code"], r["raw"], r["unit"]) for r in doc["readings"]]
            == [(item, raw, "Ω") for _, _, item, raw in values],
            f"检验单 {docs[i]['no']} 读数、判定或来源不符",
        )
    original = client.get(f"files/{saved['file_id']}").raise_for_status()
    _check(original.content == content, "下载的 CSV 与原表不符")


def measure_import(env, addr, rows=1000, rounds=5) -> dict:
    """Run serial imports. Times include HTTP and JSON decoding, excluding checks and CSV creation.

    A new run_id isolates each call. Pass the returned run_id and zero-based round index to
    _batch to reproduce the exact input. Only successful calls contribute to timing percentiles.
    """
    _check(env.get("QMS_DB") == "quality_test_ops", "仅允许 quality_test_ops 隔离库")
    _check(re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}/api/", addr), "仅允许隔离回环 API")
    _check(type(rows) is int and 1 <= rows <= 10000, "每份 CSV 需要 1 至 10,000 行数据")
    _check(type(rounds) is int and 1 <= rounds <= 500, "轮数须为 1 至 500")
    run_id = uuid4().hex
    timings = {"preview": [], "confirm": [], "replay": []}
    errors = []
    attempted = created = 0
    sheets = (rows + 1) // 2
    with httpx.Client(base_url=addr, trust_env=False, timeout=httpx.Timeout(300, connect=5)) as client:
        health = client.get("health").raise_for_status().json()
        _check(health.get("test") is True and health.get("status") == "ok", "拒绝访问非测试服务")
        login = client.post("login", json={"username": "admin", "password": env["DEMO_PASSWORD"]})
        user = login.raise_for_status().json()
        _check(user.get("demo") is True and user.get("role") == "admin", "仅允许隔离模拟管理员")
        population = _population(client)
        for index in range(rounds):
            content, expected = _batch(run_id, index, rows, population)
            files = {"file": (f"A08-{run_id}-{index:03d}.csv", content, "text/csv")}
            attempted += 1
            stage = "preview"
            try:
                start = time.perf_counter()
                preview = client.post("imports/preview", files=files).raise_for_status().json()
                elapsed = time.perf_counter() - start
                _check(
                    preview["errors"] == preview["duplicates"] == 0
                    and preview["token"]
                    and preview["created"] == sheets
                    and preview["total"] == len(preview["rows"]) == rows
                    and all(r["result"] == "待判定" for r in preview["rows"]),
                    f"预览数量或判定不符，错误行数 {preview['errors']}",
                )
                timings[stage].append(elapsed)
                form = {"token": preview["token"]}
                del preview
                stage = "confirm"
                start = time.perf_counter()
                saved = client.post("imports/confirm", files=files, data=form).raise_for_status().json()
                elapsed = time.perf_counter() - start
                docs = saved["records"]
                _check(
                    saved["created"] == len(docs) == sheets
                    and saved["duplicates"] == 0
                    and len({d["id"] for d in docs}) == len({d["no"] for d in docs}) == sheets
                    and [d["code"] for d in docs] == [row[1] for row in expected[::2]],
                    "确认导入单数、单号或对象不符",
                )
                timings[stage].append(elapsed)
                created += saved["created"]
                stage = "replay"
                start = time.perf_counter()
                retry = client.post("imports/confirm", files=files, data=form).raise_for_status().json()
                elapsed = time.perf_counter() - start
                _check(
                    retry["created"] == 0 and retry["duplicates"] == sheets and retry["records"] == docs,
                    "重复确认时未返回全部原单",
                )
                timings[stage].append(elapsed)
                stage = "verify"
                _verify(client, saved, expected, content)
            except (httpx.HTTPError, KeyError, ValueError, TypeError, IndexError) as exc:
                errors.append(
                    {"round": index + 1, "stage": stage, "error": f"{type(exc).__name__}: {str(exc)[:250]}"}
                )
                # After a transport failure the server might still be committing this batch.
                if isinstance(exc, httpx.TransportError):
                    break
    return {
        "run_id": run_id,
        "motors": population,
        "concurrency": 1,
        "rows": rows,
        "rounds": rounds,
        "total_rows": attempted * rows,
        "confirmed_rows": len(timings["confirm"]) * rows,
        "created": created,
        "succeeded": attempted - len(errors),
        "failed": len(errors),
        "skipped": rounds - attempted,
        "errors": errors,
        **{stage: _stats(times) for stage, times in timings.items()},
    }
