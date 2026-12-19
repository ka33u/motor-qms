#!/bin/bash
set -eau
cd "$(dirname "$0")/.."
if [ -z "${DEMO_PASSWORD:-}" ]; then source .local/trial.env; fi
unset DATABASE_URL
export QMS_DB="${QMS_DB:-quality_test}" DATA_DIR="$PWD/.local/${QMS_DB:-quality_test}-data"
[[ "$QMS_DB" == quality_test* ]] || exit 2
.venv/bin/alembic upgrade head
.venv/bin/python -m server.manage demo
.venv/bin/python -m pytest -q -s "$@"
