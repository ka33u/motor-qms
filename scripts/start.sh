#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
export PATH="$PWD/.venv/bin:$PATH"
umask 077
if [ -z "${DATABASE_URL:-}" ]; then bash scripts/database.sh start; fi
alembic upgrade head
if [ ! -f dist/index.html ]; then npm run build; fi
exec python -m uvicorn server.main:app --host "${HOST:-127.0.0.1}" --port "${PORT:-8820}"
