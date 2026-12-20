"""Measure a disposable, local QMS installation. Never use a configured application DSN."""

import argparse
import csv
import io
import json
import os
import platform
import shutil
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime, timedelta
from pathlib import Path
from threading import Barrier
from zoneinfo import ZoneInfo

import httpx
import psycopg

from . import acceptance_ops as ops

TZ = ZoneInfo("Asia/Shanghai")
CASES = (
    "motor",
    "batch",
    "incident_link",
    "incidents",
    "summary",
    "home",
    "inspections",
    "filtered",
    "readings",
)
GIB = 1024**3


def users(env, count):
    with psycopg.connect(host=env["PGHOST"], port=env["PGPORT"], dbname=ops.NAME) as conn:
        conn.execute(
            """INSERT INTO users(username,name,role,password_hash)
                   SELECT 'perf'||n,'模拟查询员'||n,'inspector',password_hash
                   FROM users CROSS JOIN generate_series(0,CAST(%s AS integer)) n
                   WHERE username='inspector' ON CONFLICT (username) DO NOTHING""",
            (count - 1,),
        )


def shaft_filters(start):
    return {
        "sort": "inspected_at",
        "drawing": "LOAD-D-S",
        "revision": "A",
        "process": "精加工",
        "from": start,
        "item_code": "DIA_DE",
        "point": "P01",
        "min": "69.951",
        "max": "70.050",
    }


def request(client, case, motor, batch, start, gate):
    m, b = f"LOAD-M-{motor}", f"LOAD-B-{batch}"
    path, params = {
        "motor": ("trace", {"code": m, "page": 1, "size": 10}),
        "batch": ("trace", {"code": b, "page": 1, "size": 10}),
        "incident_link": ("incidents", {"code": m, "size": 3}),
        "incidents": ("incidents", {"start": start, "category": "试验", "pending": "true"}),
        "summary": ("incidents/summary", {}),
        "home": ("home", {}),
        "inspections": ("inspections", {"sort": "inspected_at"}),
        "filtered": ("readings", shaft_filters(start)),
        "readings": ("readings", {"sort": "inspected_at"}),
    }[case]
    gate.wait(timeout=15)
    t = time.perf_counter()
    try:
        data = client.get(path, params=params).raise_for_status().json()
        elapsed = time.perf_counter() - t
        if case == "motor":
            parts = {r["code"] for r in data["parts"]}
            ok = (
                data["object"]["code"] == m
                and {f"LOAD-S-{motor}", f"LOAD-B-{(motor - 1) // 10 + 1}"} <= parts
                and data["timeline"]
            )
        elif case == "batch":
            expected = {f"LOAD-M-{n}" for n in range(batch * 10 - 9, batch * 10 + 1)}
            ok = (
                data["object"]["code"] == b
                and {r["code"] for r in data["motors"] if r["evidence"] == "确认装用"} == expected
            )
        elif case == "summary":
            ok = data["today"] > 0 and data["pending"] > 0
        elif case == "home":
            ok = len(data["recent"]) == 8 and len(data["counts"]) == 4
        else:
            ok = 0 < len(data["items"]) <= data["total"]
            if case == "incident_link":
                ok = ok and data["items"][0]["code"] == m
            if case == "filtered":
                ok = ok and all(
                    r["item_code"] == "DIA_DE"
                    and r["point"] == "P01"
                    and r["drawing"] == "LOAD-D-S"
                    and r["revision"] == "A"
                    and r["process"] == "精加工"
                    and 69.951 <= float(r["value"]) <= 70.050
                    and r["instrument"]
                    for r in data["items"]
                )
        if not ok:
            raise ValueError("未返回预期的关联数据")
        return elapsed, None, data.get("total")
    except (httpx.HTTPError, KeyError, ValueError, TypeError, IndexError) as exc:
        code = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else type(exc).__name__
        return None, str(code), None


def queries(addr, password, motors, concurrency, waves, cases=CASES):
    start = (datetime.now(TZ).date() - timedelta(days=89)).isoformat()
    report = {}
    with ExitStack() as stack, ThreadPoolExecutor(max_workers=concurrency) as pool:
        clients = []
        for n in range(concurrency):
            client = stack.enter_context(httpx.Client(base_url=addr, trust_env=False, timeout=90))
            client.post("login", json={"username": f"perf{n}", "password": password}).raise_for_status()
            clients.append(client)
        for case in cases:
            times, errors, totals = [], [], set()
            mix = {}
            started = time.perf_counter()
            for wave in range(waves):
                gate = Barrier(concurrency)

                futures = []
                for i, client in enumerate(clients):
                    operation = CASES[(i + wave) % len(CASES)] if case == "mixed" else case
                    if case == "mixed":
                        mix[operation] = mix.get(operation, 0) + 1
                    rank = (i * waves + wave) / max(1, concurrency * waves - 1)
                    futures.append(
                        pool.submit(
                            request,
                            client,
                            operation,
                            1 + round(rank * (motors - 1)),
                            1 + round(rank * (motors // 10 - 1)),
                            start,
                            gate,
                        )
                    )
                for task in futures:
                    seconds, err, total = task.result()
                    if err:
                        errors.append(err)
                    else:
                        times.append(seconds)
                    if total is not None and not mix:
                        totals.add(total)
                if errors:
                    break
            duration = time.perf_counter() - started
            stats = {
                "concurrency": concurrency,
                "samples": len(times) + len(errors),
                "errors": len(errors),
                "rps": round(len(times) / duration, 2),
            }
            if times:
                stats.update(
                    {
                        k: ops.percentile(times, v)
                        for k, v in (("p50_ms", 50), ("p95_ms", 95), ("p99_ms", 99), ("max_ms", 100))
                    }
                )
            if errors:
                stats["reasons"] = sorted(set(errors))
            if totals:
                stats["matched"] = sorted(totals)
            if mix:
                stats["operations"] = mix
            print(case, stats, flush=True)
            report[case] = stats
    return report


def export_check(env, addr):
    start = (datetime.now(TZ).date() - timedelta(days=89)).isoformat()
    filters = shaft_filters(start)
    with ops.session(addr, env["DEMO_PASSWORD"]) as client:
        page = client.get("readings", params=filters).raise_for_status().json()
        begin = time.perf_counter()
        job = client.post("exports", json=filters).raise_for_status().json()
        path = f"exports/{job['id']}"
        while job.get("state") != "已完成":
            if job.get("state") == "失败" or time.perf_counter() - begin > 180:
                raise RuntimeError("后台导出失败或超时")
            time.sleep(0.1)
            job = client.get(path).raise_for_status().json()
        content = client.get(path + "/download").raise_for_status().content
        seconds = time.perf_counter() - begin
    records = csv.DictReader(io.StringIO(content.decode("utf-8-sig")))
    exported = [(r["检验单号"], r["原始输入"], r["量具编号"]) for r in records]
    with psycopg.connect(host=env["PGHOST"], port=env["PGPORT"], dbname=ops.NAME) as conn:
        expected = conn.execute(
            """SELECT i.no,r.raw,r.instrument FROM inspections i
                 JOIN readings r ON i.id=r.inspection_id
                 WHERE i.drawing='LOAD-D-S' AND i.revision='A' AND i.process='精加工'
                 AND i.inspected_at>=%s AND r.item_code='DIA_DE' AND r.point='P01'
                 AND r.value BETWEEN 69.951 AND 70.050
                 ORDER BY i.inspected_at DESC,i.id DESC,r.id ASC""",
            (datetime.fromisoformat(start).replace(tzinfo=TZ),),
        ).fetchall()
    assert job["total"] == page["total"] == len(exported) > len(page["items"])
    assert exported == expected
    return {
        "rows": len(exported),
        "first_page": len(page["items"]),
        "bytes": len(content),
        "seconds": round(seconds, 3),
    }


def counts(env):
    values = ops.sql(
        env,
        """SELECT (SELECT count(*) FROM objects),(SELECT count(*) FROM assemblies),
             (SELECT count(*) FROM inspections),(SELECT count(*) FROM readings),
             (SELECT count(*) FROM incidents),(SELECT count(*) FROM files),
             pg_database_size(current_database()),(SELECT version_num FROM alembic_version)""",
    )[0]
    result = dict(
        zip(
            (
                "objects",
                "assemblies",
                "inspections",
                "readings",
                "incidents",
                "files",
                "database_bytes",
                "revision",
            ),
            values,
            strict=True,
        )
    )
    totals = ops.sql(env, "SELECT sum(inspections),sum(readings) FROM list_totals")
    if totals != [(result["inspections"], result["readings"])]:
        raise RuntimeError("检验单或读数累计值与同库逐表统计不一致")
    print("data", result, flush=True)
    return result


def environment(env):
    config = ops.sql(
        env,
        """SELECT version(),current_setting('shared_buffers'),current_setting('max_wal_size'),
        current_setting('fsync'),current_setting('checkpoint_timeout')""",
    )[0]
    return {
        "platform": platform.platform(),
        "python": platform.python_version(),
        "cpu": os.cpu_count(),
        **dict(
            zip(
                ("postgres", "shared_buffers", "max_wal_size", "fsync", "checkpoint_timeout"),
                config,
                strict=True,
            )
        ),
    }


def grow(env, first, last, workers=1):
    from .load_data import generate

    start = time.perf_counter()
    generate(env, first, last, workers=workers)
    seconds = round(time.perf_counter() - start, 2)
    print("generation", first, last, seconds, "s", flush=True)
    return seconds


def browser_run(env, addr, motors, concurrency, waves):
    name = Path(env["PGHOST"]) / f"browser-{time.time_ns()}.json"
    try:
        ops.run(
            dict(
                env,
                QMS_BROWSER_RESULTS=str(name),
                QMS_BROWSER_SAMPLING="spread",
                QMS_BROWSER_TIMEOUT_MS="45000",
            ),
            "node",
            "scripts/trace_browser.mjs",
            addr,
            "LOAD",
            str(motors),
            str(concurrency),
            str(waves),
        )
    except subprocess.CalledProcessError:
        if not name.exists() or json.loads(name.read_text()).get("passed"):
            raise
    return json.loads(name.read_text())


def stage(
    env,
    motors,
    concurrency=20,
    waves=5,
    *,
    browser=False,
    import_rows=0,
    rounds=5,
    cases=CASES,
    report_mib=0,
    export=False,
):
    users(env, concurrency)
    info = {"date": datetime.now(TZ).isoformat(), "motors": motors, "before": counts(env)}
    with ops.api_server(env) as addr:
        info["api"] = queries(addr, env["DEMO_PASSWORD"], motors, concurrency, waves, cases)
        for table in ("inspections", "readings"):
            if table in info["api"] and info["api"][table].get("matched") != [info["before"][table]]:
                raise RuntimeError(f"{table} 真实行数与 API 总数不一致")
        if browser:
            info["browser"] = browser_run(env, addr, motors, concurrency, waves)
        if export:
            info["export"] = export_check(env, addr)
            print("export", info["export"], flush=True)
        if report_mib:
            from .load_reports import reports

            info["reports"] = reports(env, addr, motors, concurrency, waves, report_mib)
            print("reports", info["reports"], flush=True)
        if import_rows:
            from .load_import import measure_import

            info["csv"] = measure_import(env, addr, import_rows, rounds)
            print("CSV", info["csv"], flush=True)
        if import_rows or report_mib:
            info["after"] = counts(env)
            csv = info.get("csv", {})
            uploads = info.get("reports", {})
            for table, expected in (
                ("incidents", uploads.get("created", 0)),
                ("inspections", csv.get("created", 0)),
                ("readings", csv.get("confirmed_rows", 0)),
                ("files", uploads.get("files", 0) + csv.get("confirm", {}).get("count", 0)),
            ):
                if info["after"][table] - info["before"][table] != expected:
                    raise RuntimeError(f"{table} 实际增量与成功写入量不一致")
    return info


def main():
    parser = argparse.ArgumentParser(
        description="隔离压测，台数按升序填写。每台 10 张单、200 条读数、1 条每日异常。"
    )
    parser.add_argument("--motors", nargs="+", type=int, default=[100])
    parser.add_argument("--concurrency", type=int, default=20)
    parser.add_argument("--waves", type=int, default=5)
    parser.add_argument(
        "--workers", type=int, choices=range(1, 7), default=1, help="造数线程，独立于 API 并发"
    )
    parser.add_argument(
        "--report-mib", type=int, default=0, help="最后一档并发提报异常的单附件 MiB，0 跳过"
    )
    parser.add_argument("--browser", action="store_true", help="最后一档运行 Chrome 追溯，需先构建前端")
    parser.add_argument("--export", action="store_true", help="核对末档近 90 天转轴明细完整导出")
    parser.add_argument("--import-rows", type=int, default=100, help="最后一档导入每份 CSV 行数，0 跳过")
    parser.add_argument("--rounds", type=int, default=5, help="CSV 文件数")
    parser.add_argument("--cases", choices=(*CASES, "mixed"), nargs="+", default=CASES)
    parser.add_argument("--output", type=Path, help="另存到新 JSON 文件")
    opts = parser.parse_args()
    if not 0 <= opts.report_mib <= 5 or opts.report_mib * opts.concurrency * opts.waves > 512:
        parser.error("附件每份至多 5 MiB，合计至多 512 MiB")
    if opts.motors != sorted(set(opts.motors)) or any(n % 10 or not 10 <= n <= 150000 for n in opts.motors):
        parser.error("台数必须为 10 至 150000 的整十数，且逐级递增")
    if not (
        1 <= opts.concurrency <= 80
        and 1 <= opts.waves <= 100
        and 0 <= opts.import_rows <= 10000
        and 1 <= opts.rounds <= 50
    ):
        parser.error("并发 1…80、轮数 1…100、CSV 行数 0…10000、文件数 1…50")
    if not __debug__:
        parser.error("验证工具不可在 python -O 下运行")
    temp = "/private/tmp" if Path("/private/tmp").exists() else "/tmp"
    large = opts.motors[-1] >= 10000
    minimum = (20 if large else 2) * GIB + 320000 * opts.motors[-1]
    if shutil.disk_usage(temp).free < minimum:
        parser.error(f"为临时数据及 WAL 预留至少 {minimum / GIB:.1f} GiB 可用空间")
    os.umask(0o077)
    if opts.output:
        opts.output.touch(exist_ok=False)
    failed = False
    with (
        tempfile.TemporaryDirectory(prefix="qms-load-", dir=temp) as tmp,
        ops.database(Path(tmp), large=large) as env,
    ):
        ops.run(env, ops.PYTHON, "-m", "alembic", "upgrade", "head")
        ops.run(env, ops.PYTHON, "-m", "server.manage", "demo")
        result = {"environment": environment(env), "stages": []}
        print(result["environment"], flush=True)
        first = 1
        for motors in opts.motors:
            seconds = grow(env, first, motors, opts.workers)
            final = motors == opts.motors[-1]
            info = stage(
                env,
                motors,
                opts.concurrency,
                opts.waves,
                browser=opts.browser and final,
                export=opts.export and final,
                import_rows=opts.import_rows if final else 0,
                rounds=opts.rounds,
                report_mib=opts.report_mib if final else 0,
                cases=opts.cases,
            )
            info["generation_seconds"] = seconds
            result["stages"].append(info)
            first = motors + 1
            if opts.output:
                opts.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
            failed |= any(s["errors"] for s in info["api"].values()) or bool(
                info.get("csv", {}).get("failed")
            )
            failed |= not info.get("browser", {}).get("passed", True)
            failed |= any(
                info["api"].get(case, {}).get("p95_ms", 0) > limit
                for case, limit in (("motor", 2000), ("batch", 3000))
            )
    if failed:
        raise SystemExit("存在请求失败或追溯 API 超时，请检查报告")


if __name__ == "__main__":
    main()
