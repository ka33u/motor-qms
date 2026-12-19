#!/bin/bash
# Explicit, opt-in initialization for a NEW local demo. Never touches an external DSN.
set -eu
cd "$(dirname "$0")/.."
unset DATABASE_URL
export QMS_DB=quality DATA_DIR="$PWD/.local/data"
umask 077
bash scripts/database.sh start
.venv/bin/alembic upgrade head
if [ ! -f .local/trial.env ]; then
    .venv/bin/python -c 'import secrets; print("DEMO_PASSWORD="+secrets.token_urlsafe(18))' > .local/trial.env
fi
set -a
source .local/trial.env
set +a
.venv/bin/python -m server.manage demo
echo '模拟账号 admin、inspector、supervisor 等，密码见 .local/trial.env'
exec bash scripts/start.sh
