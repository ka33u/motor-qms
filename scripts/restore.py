"""Restore a trusted backup to a newly created database and a new attachment volume."""

import argparse
import json
import os
import re
import subprocess
from pathlib import Path

from sqlalchemy import create_engine, text

from server.core import DATA, engine

from .backup import client_env, copy_blobs, digest


def restore(source, database, data_dir):
    os.umask(0o077)
    source = source.expanduser().resolve()
    target = data_dir.expanduser().resolve()
    manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
    dump = source / "quality.dump"
    if not re.fullmatch("[a-z][a-z0-9_]{0,62}", database) or database in (
        manifest["database"],
        engine.url.database,
        "postgres",
        "template0",
        "template1",
    ):
        raise ValueError("目标必须是另一个全新数据库，仅允许小写字母、数字和下划线")
    if target.exists() or target.is_relative_to(source) or target.is_relative_to(DATA):
        raise ValueError("请指定一个独立、全新的附件目录")
    if manifest["format"] != 1 or dump.is_symlink() or digest(dump) != manifest["dump_sha256"]:
        raise ValueError("数据库备份缺损或校验失败")
    env = client_env()
    # No drop, no clean, no replace. createdb refuses any pre-existing target.
    subprocess.run(
        [
            "createdb",
            "--no-password",
            "--maintenance-db=postgres",
            "--template=template0",
            "--encoding=UTF8",
            database,
        ],
        check=True,
        env=env,
    )
    target.mkdir(mode=0o700, parents=True, exist_ok=False)
    subprocess.run(
        [
            "pg_restore",
            "--no-password",
            "--no-owner",
            "--no-acl",
            "--exit-on-error",
            "--single-transaction",
            "--dbname",
            database,
            str(dump),
        ],
        env=env,
        check=True,
    )
    restored = create_engine(engine.url.set(database=database))
    with restored.connect() as db:
        if db.execute(text("SELECT version_num FROM alembic_version")).scalar_one() != manifest["revision"]:
            raise ValueError("数据库迁移版本不符")
        stats = copy_blobs(db, source, target)
        if any(value != manifest[key] for key, value in stats.items()):
            raise ValueError("附件清单不符，请勿启用此恢复目录")
    print("恢复核验完成", database, target, stats)


if __name__ == "__main__":
    args = argparse.ArgumentParser(description="仅恢复受信任备份，拒绝覆盖已有数据库及目录")
    args.add_argument("directory", type=Path)
    args.add_argument("--database", required=True)
    args.add_argument("--data-dir", type=Path, required=True)
    opts = args.parse_args()
    restore(opts.directory, opts.database, opts.data_dir)
