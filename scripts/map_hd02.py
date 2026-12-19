"""Install one validated local read-only template catalog, never overwrite an existing mapping."""

import argparse
import json
import os
from pathlib import Path

from server.hd02 import CATALOG, MAX_FILE, FormError, parse_blank


def main():
    parser = argparse.ArgumentParser(description="校验 HD/JL-ZL-02 部件空表并提取模板候选项")
    parser.add_argument("source", type=Path, help="Excel 97–2003 .xls 空白工作簿")
    parser.add_argument("--install", action="store_true", help="仅在未配置映射时写入本机 DATA_DIR")
    args = parser.parse_args()
    try:
        with args.source.open("rb") as f:
            catalog = parse_blank(f.read(MAX_FILE + 1))
    except (OSError, FormError) as exc:
        parser.error(str(exc))
    print(catalog["form"], catalog["sha256"])
    print(
        len(catalog["sheets"]),
        "张工作表",
        catalog["populated"],
        "张有项目",
        catalog["item_count"],
        "项",
        catalog["levels"],
    )
    for sheet in catalog["sheets"]:
        print(sheet["name"], len(sheet["items"]), *sheet["warnings"])
    if args.install:
        os.umask(0o077)
        CATALOG.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(catalog, ensure_ascii=False, indent=2)
        try:
            with CATALOG.open("x", encoding="utf-8") as dest:
                dest.write(payload)
        except FileExistsError:
            parser.error("已有映射，未覆盖。可从检验模板页面临时预览其他工作簿")
        print("已配置本机候选库", CATALOG)


if __name__ == "__main__":
    main()
