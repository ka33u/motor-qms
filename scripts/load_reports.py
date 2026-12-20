"""Exercise the incident form, idempotent retry and downloads with real same-name files."""

import hashlib
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from threading import Barrier
from uuid import uuid4

import httpx

from . import acceptance_ops as ops


def reports(env, addr, motors, concurrency, waves, mib):
    if env["QMS_DB"] != ops.NAME or not re.fullmatch(r"http://127\.0\.0\.1:\d+/api/", addr):
        raise ValueError("仅允许隔离的回环压测服务")
    if not 1 <= mib <= 5 or mib * concurrency * waves > 512:
        raise ValueError("模拟附件总量过大")
    size = mib * 1024 * 1024
    body = b"U,0.123\n" * ((size - 64) // 8)
    seen, keys = set(), set()
    times = {"submit": [], "retry": [], "download": []}

    def submit(client, seq, gate):
        rid = uuid4().hex
        payload = ("run," + rid).ljust(63).encode() + b"\n" + body
        code = f"LOAD-M-{1 + seq * (motors - 1) // max(1, concurrency * waves - 1)}"
        form = {
            "data": json.dumps(
                {
                    "code": code,
                    "client_request_id": rid,
                    "category": "试验",
                    "title": "压测异常",
                    "description": "模拟试验记录，核对原件与重复提交",
                }
            )
        }
        files = {"files": ("sample.csv", payload, "text/csv")}
        results = {}
        for stage in ("submit", "retry"):
            gate.wait(timeout=90)
            start = time.perf_counter()
            doc = client.post("incidents/report", data=form, files=files).raise_for_status().json()
            results[stage] = time.perf_counter() - start
            assert (
                doc["replayed"] == (stage == "retry") and doc["code"] == code and doc["status"] == "待处理"
            )
            assert len(doc["files"]) == len(doc["events"]) == 1
            if stage == "submit":
                ident = doc["id"]
                file = doc["files"][0]
            else:
                assert doc["id"] == ident and doc["files"][0]["id"] == file["id"]
        assert file["size"] == size and file["sha256"] == hashlib.sha256(payload).hexdigest()
        gate.wait(timeout=90)
        start = time.perf_counter()
        saved = client.get(f"files/{file['id']}").raise_for_status().content
        results["download"] = time.perf_counter() - start
        assert saved == payload
        return ident, file["id"], results

    with ExitStack() as stack, ThreadPoolExecutor(max_workers=concurrency) as pool:
        clients = []
        for i in range(concurrency):
            c = stack.enter_context(httpx.Client(base_url=addr, trust_env=False, timeout=90))
            assert c.get("health").raise_for_status().json()["test"]
            c.post(
                "login", json={"username": f"perf{i}", "password": env["DEMO_PASSWORD"]}
            ).raise_for_status()
            clients.append(c)
        for wave in range(waves):
            gate = Barrier(concurrency)
            jobs = [pool.submit(submit, c, i * waves + wave, gate) for i, c in enumerate(clients)]
            for job in jobs:
                ident, key, results = job.result()
                seen.add(ident)
                keys.add(key)
                for k, v in results.items():
                    times[k].append(v)
    assert len(seen) == len(keys) == waves * concurrency
    return {
        "concurrency": concurrency,
        "created": len(seen),
        "files": len(keys),
        "bytes_per_file": size,
        "errors": 0,
        **{
            action: {
                "samples": len(samples),
                **{
                    k: ops.percentile(samples, p)
                    for k, p in (("p50_ms", 50), ("p95_ms", 95), ("p99_ms", 99), ("max_ms", 100))
                },
            }
            for action, samples in times.items()
        },
    }
