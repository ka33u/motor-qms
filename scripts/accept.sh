#!/bin/bash
# A non-destructive run creates a separate test database/volume and leaves them for review.
set -eu
cd "$(dirname "$0")/.."
umask 077
unset DATABASE_URL
export QMS_DB="quality_test_$(date +%Y%m%d%H%M%S)_$$" DATA_DIR=""
export DATA_DIR="$PWD/.local/$QMS_DB-data"
export DEMO_PASSWORD="$(.venv/bin/python -c 'import secrets;print(secrets.token_urlsafe(20))')"
bash scripts/database.sh start
bash scripts/database.sh createdb "$QMS_DB"
echo "隔离回归使用 $QMS_DB"
export QMS_TEST_UI=1
npm run build -- --outDir .local/test-ui
bash scripts/test.sh
if [ -n "${HD02_SOURCE:-}" ]; then .venv/bin/python -m scripts.map_hd02 "$HD02_SOURCE" --install; fi
.venv/bin/python -m uvicorn server.main:app --host 127.0.0.1 --port 8821 > ".local/$QMS_DB.log" 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true' EXIT
for n in {1..50}; do
  kill -0 "$server_pid"
  if curl -fsS http://127.0.0.1:8821/api/health 2>/dev/null | grep -q '"test":true'; then break; fi
  sleep 0.2
done
kill -0 "$server_pid"
FULL=1 bash scripts/e2e.sh
node tests/extended.mjs
node tests/import_ui.mjs
node tests/assembly_ui.mjs
node tests/accounts_ui.mjs
node tests/entry_guard_ui.mjs
node tests/trace_filter_ui.mjs
node tests/export_history_ui.mjs
node tests/incident_report_ui.mjs
node tests/incident_links_ui.mjs
node tests/incident_flow_ui.mjs

if [ -n "${HD02_SOURCE:-}" ]; then node tests/hd02_ui.mjs; fi
