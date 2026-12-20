"""A07/A08: isolated real PostgreSQL and loopback Uvicorn acceptance run."""

import argparse
import csv
import hashlib
import io
import json
import math
import os
import platform
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from pathlib import Path
from threading import Barrier
from urllib.parse import urlencode

import httpx
import psycopg

PYTHON = sys.executable
ROOT = Path(__file__).resolve().parents[1]
NAME = "quality_test_ops"
RESTORED = "quality_test_recovered"


def run(env, *cmd):
    subprocess.run(cmd, check=True, env=env, cwd=ROOT)


def url(env, name):
    return f"postgresql+psycopg:///{name}?" + urlencode({"host": env["PGHOST"], "port": env["PGPORT"]})


@contextmanager
def database(folder, *, large=False):
    # Never inherit a live DSN or PG* cluster settings from the invoking environment.
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    env.update(
        PGHOST=str(folder),
        PGDATA=str(folder / "db"),
        PGPORT="55489",
        DEMO_PASSWORD=secrets.token_urlsafe(24),
        COOKIE_SECURE="0",
        DATA_DIR=str(folder / "volume"),
        QMS_DB=NAME,
    )
    env["DATABASE_URL"] = url(env, NAME)
    run(env, "initdb", "-E", "UTF8", "--locale=C", "--auth-local=peer", "--auth-host=reject")
    # Only the disposable load-test instance gets larger buffers and WAL headroom.
    options = "-c shared_buffers=2GB -c max_wal_size=8GB -c checkpoint_timeout=15min" if large else ""
    run(
        env,
        "pg_ctl",
        "-l",
        str(folder / "postgres.log"),
        "-o",
        f"-k '{folder}' -p 55489 -c listen_addresses='' {options}",
        "-w",
        "start",
    )
    try:
        run(env, "createdb", NAME)
        yield env
    finally:
        run(env, "pg_ctl", "-w", "stop")


def sql(env, statement, name=NAME):
    with psycopg.connect(host=env["PGHOST"], port=env["PGPORT"], dbname=name) as conn:
        return conn.execute(statement).fetchall()


def evidence(env, name=NAME):
    assert sql(
        env,
        """SELECT sum(inspections)=(SELECT count(*) FROM inspections),
                      sum(readings)=(SELECT count(*) FROM readings) FROM list_totals""",
        name,
    ) == [(True, True)]
    data = sql(
        env,
        """SELECT m.code,m.serial_no,p.code,a.position,a.installed_at,
                   i.no,i.result,i.status,f.id,f.sha256,f.storage_key,x.item_code,x.raw
            FROM assemblies a JOIN objects m ON m.id=a.motor_id JOIN objects p ON p.id=a.part_id
            JOIN inspections i ON i.object_id IN (m.id,p.id)
            JOIN file_links l ON l.inspection_id=i.id JOIN files f ON f.id=l.file_id
            JOIN readings x ON x.inspection_id=i.id
            WHERE m.code='M-001' AND a.removed_at IS NULL
            ORDER BY p.code,i.no,x.id,f.id""",
        name,
    )
    assert {r[2] for r in data} == {"B-1208", "B-1211", "S-001"}
    assert {r[11] for r in data} >= {"R_UV", "DIA_DE", "ID"}
    hashes = {r[8]: r[9] for r in data}
    assert len(hashes) >= 4
    for r in data:
        key = r[10]
        path = Path(env["DATA_DIR"]) / "files" / key[:2] / key
        assert hashlib.sha256(path.read_bytes()).hexdigest() == r[9]
    return data, hashes


@contextmanager
def api_server(env):
    # Hand a pre-bound socket to this process only. Never attach to an existing port.
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        addr = f"http://127.0.0.1:{sock.getsockname()[1]}/api/"
        fd = sock.fileno()
        proc = subprocess.Popen(
            [
                PYTHON,
                "-m",
                "uvicorn",
                "server.main:app",
                "--fd",
                str(fd),
                "--log-level",
                "warning",
                "--no-access-log",
            ],
            cwd=ROOT,
            env=env,
            pass_fds=[fd],
        )
        try:
            with httpx.Client(base_url=addr, trust_env=False, timeout=3) as client:
                for _ in range(150):
                    if proc.poll() is not None:
                        raise RuntimeError("隔离 API 启动失败")
                    try:
                        if client.get("health").raise_for_status().json()["status"] == "ok":
                            break
                    except httpx.TransportError:
                        pass
                    time.sleep(0.1)
                else:
                    raise RuntimeError("隔离 API 启动超时")
            yield addr
        finally:
            proc.terminate()
            proc.wait(timeout=30)


@contextmanager
def session(addr, password):
    with httpx.Client(base_url=addr, trust_env=False, timeout=60) as client:
        client.post("login", json=dict(username="admin", password=password)).raise_for_status()
        yield client


def a07(env, folder):
    run(env, PYTHON, "-m", "alembic", "upgrade", "head")
    run(env, PYTHON, "-m", "server.manage", "demo")
    print("A07 PostgreSQL, Alembic", sql(env, "SELECT version(),version_num FROM alembic_version"))
    original, hashes = evidence(env)
    attachment = b"incident,checks\nA07,1\n"
    with api_server(env) as addr, session(addr, env["DEMO_PASSWORD"]) as client:
        assert (
            client.get("objects/by-code", params={"code": "M-001"}).raise_for_status().json()["code"]
            == "M-001"
        )
        sheet = client.get("inspections", params={"q": "M-001"}).raise_for_status().json()["items"][0]
        incident = (
            client.post(
                "incidents/report",
                data={
                    "data": json.dumps(
                        dict(
                            title="隔离恢复测试",
                            description="核对现场附件及检验单关联",
                            code="M-001",
                            inspection_id=sheet["id"],
                        )
                    )
                },
                files={"files": ("A07.csv", attachment, "text/csv")},
            )
            .raise_for_status()
            .json()
        )
        client.post(
            f"incidents/{incident['id']}/claim", json={"version": incident["version"]}
        ).raise_for_status()
    run(env, "pg_ctl", "-l", str(folder / "postgres.log"), "-w", "restart")
    assert evidence(env)[0] == original
    backup = str(folder / "backup")
    run(env, PYTHON, "-m", "scripts.backup", backup)
    data = str(folder / "restored-files")
    run(env, PYTHON, "-m", "scripts.restore", backup, "--database", RESTORED, "--data-dir", data)
    recovered = dict(env, DATABASE_URL=url(env, RESTORED), DATA_DIR=data, QMS_DB=RESTORED)
    assert evidence(recovered, RESTORED)[0] == original
    assert sql(recovered, "SELECT count(*) FROM sessions", RESTORED) == [(0,)]
    with api_server(recovered) as addr, session(addr, env["DEMO_PASSWORD"]) as client:
        restored = client.get(f"incidents/{incident['id']}").raise_for_status().json()
        assert restored["no"] == incident["no"] and restored["inspection_id"] == sheet["id"]
        assert restored["status"] == "处理中" and len(restored["events"]) == 2
        doc = restored["files"][0]
        assert doc["sha256"] == hashlib.sha256(attachment).hexdigest()
        assert client.get(f"files/{doc['id']}").raise_for_status().content == attachment
        print("A07 PASS · restored incident, inspection reference, two events and original attachment")
        trace = client.get("trace", params={"code": "M-001"}).raise_for_status().json()
        assert {p["code"] for p in trace["parts"]} == {"S-001", "B-1208", "B-1211"}
        assert {f["id"] for item in trace["timeline"] for f in item["files"]} == set(hashes)
        for fid, checksum in hashes.items():
            body = client.get(f"files/{fid}").raise_for_status().content
            assert hashlib.sha256(body).hexdigest() == checksum
    print(
        f"A07 PASS · fresh migration, restart, isolated restore · M-001 {len(original)} joined rows, "
        f"{len(hashes)} file downloads matched SHA-256 · first={next(iter(hashes.values()))}"
    )


def percentile(values, pct):
    return round(sorted(values)[math.ceil(len(values) * pct / 100) - 1] * 1000, 2)


def measure(client, code, key, barrier):
    barrier.wait(timeout=30)
    start = time.perf_counter()
    result = client.get("trace", params={"code": code}).raise_for_status().json()
    elapsed = time.perf_counter() - start
    assert result["object"]["code"] == code and result[key], result
    return elapsed


def load_import(client):
    previews, writes = [], []
    for batch in range(10):
        buf = io.StringIO(newline="")
        out = csv.writer(buf)
        out.writerow(
            ["来源系统", "设备流水", "业务行标识", "对象编号", "检验时间", "项目代码", "实测值", "单位"]
        )
        for i in range(20):
            for code in ("R_UV", "R_VW"):
                out.writerow(["A08", f"run-{batch}-{i}", code, "M-002", "2026-10-01", code, "0.235", "Ω"])
        content = {"file": ("A08.csv", buf.getvalue().encode("utf-8-sig"), "text/csv")}
        start = time.perf_counter()
        data = client.post("imports/preview", files=content).raise_for_status().json()
        middle = time.perf_counter()
        assert data["created"] == 20 and data["errors"] == 0
        result = (
            client.post("imports/confirm", files=content, data={"token": data["token"]})
            .raise_for_status()
            .json()
        )
        end = time.perf_counter()
        assert result["created"] == 20
        previews.append(middle - start)
        writes.append(end - middle)
    print(
        f"A08 CSV · 1 worker, 10 files x 40 rows, 200 inspections · P95 ms "
        f"preview={percentile(previews, 95)} confirm={percentile(writes, 95)}"
    )


def a08(env, count, concurrency, waves, browser):
    run(env, PYTHON, "-m", "scripts.samples", "--count", str(count))
    prefix = sql(env, "SELECT split_part(code,'-',1) FROM objects WHERE source='性能样本' LIMIT 1")[0][0]
    print("A08", platform.platform(), "Python", platform.python_version(), "CPU", os.cpu_count())
    with api_server(env) as addr, ExitStack() as stack:
        clients = [stack.enter_context(session(addr, env["DEMO_PASSWORD"])) for _ in range(concurrency)]
        load_import(clients[0])
        print(
            "A08 objects / assemblies / inspections / readings / files",
            sql(
                env,
                """
             SELECT (SELECT count(*) FROM objects),(SELECT count(*) FROM assemblies),
                    (SELECT count(*) FROM inspections),(SELECT count(*) FROM readings),
                    (SELECT count(*) FROM files)""",
            ),
        )
        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            for kind, key, population, target in (
                ("M", "parts", count, 2000),
                ("B", "motors", (count + 9) // 10, 3000),
            ):
                times = []
                for wave in range(waves):
                    gate = Barrier(concurrency)
                    tasks = [
                        pool.submit(
                            measure,
                            c,
                            f"{prefix}-{kind}-{(wave * concurrency + i) % population + 1}",
                            key,
                            gate,
                        )
                        for i, c in enumerate(clients)
                    ]
                    times.extend(f.result() for f in tasks)
                p95 = percentile(times, 95)
                print(
                    f"A08 {kind} · concurrency={concurrency}, requests={len(times)} · ms "
                    f"P50={percentile(times, 50)} P95={p95} max={percentile(times, 100)}"
                )
                assert p95 <= target, "超出本次小样本目标"
        if browser:
            # Synthetic, transient users belong only to this fresh database.
            with psycopg.connect(host=env["PGHOST"], port=env["PGPORT"], dbname=NAME) as conn:
                conn.execute(
                    """INSERT INTO users(username,name,role,password_hash)
                    SELECT 'perf'||n,'模拟查询员'||n,'inspector',password_hash
                    FROM users CROSS JOIN generate_series(0,CAST(%s AS integer)) n
                    WHERE username='inspector'""",
                    (concurrency - 1,),
                )
            run(
                env,
                "node",
                "scripts/trace_browser.mjs",
                addr,
                prefix,
                str(count),
                str(concurrency),
                str(waves),
            )


if __name__ == "__main__":
    args = argparse.ArgumentParser(description="临时隔离 PostgreSQL，默认 200 台、20 并发、5 轮")
    args.add_argument("--count", type=int, default=200)
    args.add_argument("--concurrency", type=int, default=20)
    args.add_argument("--waves", type=int, default=5)
    args.add_argument("--only-restore", action="store_true")
    args.add_argument(
        "--browser", action="store_true", help="同时运行 Chrome 追溯首屏验收，需要先 npm run build"
    )
    opts = args.parse_args()
    if not (1 <= opts.count <= 100000 and 1 <= opts.concurrency <= 80 and 1 <= opts.waves <= 500):
        args.error("超出验收脚本参数范围")
    os.umask(0o077)
    # Short Unix socket path even on macOS, whose default TMPDIR can be long.
    temp = "/private/tmp" if Path("/private/tmp").exists() else "/tmp"
    with tempfile.TemporaryDirectory(dir=temp, prefix="qms-ops-") as tmp, database(Path(tmp)) as env:
        a07(env, Path(tmp))
        if not opts.only_restore:
            a08(env, opts.count, opts.concurrency, opts.waves, opts.browser)
