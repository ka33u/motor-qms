#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
umask 077
export PGDATA="$PWD/.local/pg" PGHOST="$PWD/.local/run" PGPORT=55486
mkdir -p "$PGHOST"
case "${1:-start}" in
  start)
    if [ ! -f "$PGDATA/PG_VERSION" ]; then
      initdb -D "$PGDATA" -E UTF8 --locale=C --auth-local=peer --auth-host=reject
    fi
    if ! pg_ctl -D "$PGDATA" status >/dev/null; then
      pg_ctl -D "$PGDATA" -l "$PWD/.local/pg.log" -o "-k '$PGHOST' -p $PGPORT -c listen_addresses=''" -w start
    fi
    if ! psql -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname='quality'" | grep -q 1; then
      createdb quality
    fi
    psql -d quality -c 'select current_database(),version()'
    ;;
  stop) pg_ctl -D "$PGDATA" -w stop ;;
  *) exec "$@" ;;
esac
