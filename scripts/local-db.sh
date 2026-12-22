#!/bin/sh
set -eu
root="${TMPDIR:-/tmp}/tomato-local-$(id -u)"
mkdir -p "$root"
chmod 700 "$root"
if [ ! -f "$root/data/PG_VERSION" ]; then
  initdb -D "$root/data" -A trust -U tomato --encoding=UTF8 --no-locale >/dev/null
fi
pg_ctl -D "$root/data" status >/dev/null || pg_ctl -D "$root/data" -o "-k '$root' -p 55439 -c listen_addresses='' -c unix_socket_permissions=0700" -l "$root/server.log" start
if [ ! -f .env ]; then
  umask 077
  printf 'DATABASE_URL=postgresql://tomato@localhost/postgres?host=%s&port=55439\nJWT_SECRET=%s\nWEBHOOK_SECRET=%s\nENABLE_EVAL=true\nSPATIAL_ENGINE=earthdistance\nPORT=4317\n' "$root" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
fi
