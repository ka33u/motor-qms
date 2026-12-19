"""Consistent PostgreSQL + immutable file snapshot, without live sessions or exports."""

import argparse
import hashlib
import json
import os
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import text

from server.core import DATA, engine


def client_env():
    """Pass the same connection settings to libpq. Do not put passwords in argv."""
    url = engine.url
    env = os.environ.copy()
    for field, value in {
        "PGHOST": url.query.get("host", url.host),
        "PGPORT": url.query.get("port", url.port),
        "PGUSER": url.username,
        "PGPASSWORD": url.password,
        "PGSSLMODE": url.query.get("sslmode"),
        "PGSSLROOTCERT": url.query.get("sslrootcert"),
        "PGDATABASE": url.database,
    }.items():
        if value is not None:
            env[field] = str(value)
    return env


def digest(path):
    with path.open("rb") as fp:
        return hashlib.file_digest(fp, "sha256").hexdigest()


def copy_blobs(connection, source, target):
    """Copy only blobs belonging to the database snapshot, checking every byte stream."""
    table = text("SELECT storage_key,size,sha256 FROM files ORDER BY id").execution_options(yield_per=500)
    count = total = 0
    for key, size, checksum in connection.execute(table):
        if not re.fullmatch("[a-f0-9]{32}", key):
            raise ValueError("附件存储键异常")
        rel = Path("files") / key[:2] / key
        src, dst = source / rel, target / rel
        if not src.resolve().is_relative_to(source) or src.is_symlink():
            raise ValueError("附件路径越界")
        if src.stat().st_size != size:
            raise ValueError(f"附件大小异常 {rel}")
        dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        h = hashlib.sha256()
        with src.open("rb") as current, dst.open("xb") as backup:
            while buf := current.read(1024 * 1024):
                h.update(buf)
                backup.write(buf)
        if h.hexdigest() != checksum or dst.stat().st_size != size:
            raise ValueError(f"附件校验失败 {rel}")
        count += 1
        total += size
    return {"file_count": count, "bytes": total}


def backup(target: Path):
    os.umask(0o077)
    target = target.expanduser().resolve()
    if target == DATA or target.is_relative_to(DATA):
        raise ValueError("备份必须放在附件卷之外")
    target.mkdir(mode=0o700, parents=True, exist_ok=False)
    dump = target / "quality.dump"
    # Files are immutable. PostgreSQL exports a single snapshot used by BOTH
    # pg_dump and the metadata cursor, so concurrent uploads cannot split them.
    with engine.connect().execution_options(isolation_level="REPEATABLE READ") as db:
        db.execute(text("SET TRANSACTION READ ONLY"))
        token = db.execute(text("SELECT pg_export_snapshot()")).scalar_one()
        revision = db.execute(text("SELECT version_num FROM alembic_version")).scalar_one()
        subprocess.run(
            [
                "pg_dump",
                "--no-password",
                "--no-owner",
                "--no-acl",
                "--format=custom",
                "--exclude-table-data=public.sessions",
                "--exclude-table-data=public.exports",
                "--snapshot",
                token,
                "--file",
                str(dump),
            ],
            env=client_env(),
            check=True,
        )
        stats = copy_blobs(db, DATA, target)
    manifest = {
        "format": 1,
        "revision": revision,
        "database": engine.url.database,
        "dump_sha256": digest(dump),
        "utc": datetime.now(timezone.utc).isoformat(),
        **stats,
    }
    # A missing manifest marks any incomplete set as unusable for restore.
    stage = target / "manifest.partial"
    stage.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    stage.replace(target / "manifest.json")
    print("备份完成", target, stats)


if __name__ == "__main__":
    args = argparse.ArgumentParser(description="备份数据库与对应原件到新目录")
    args.add_argument("directory", type=Path)
    backup(args.parse_args().directory)
