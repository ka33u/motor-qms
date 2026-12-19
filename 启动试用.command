#!/bin/bash
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:/usr/local/bin:$PATH"
unset DATABASE_URL HOST PORT QMS_DB DATA_DIR
if curl -fsS --max-time 2 http://127.0.0.1:8820/api/health 2>/dev/null | grep -q '"test":false'; then
  echo "试用服务已在运行。请访问 http://127.0.0.1:8820"
else
  echo "启动本机试用服务，浏览器访问 http://127.0.0.1:8820"
  exec bash scripts/trial.sh
fi
