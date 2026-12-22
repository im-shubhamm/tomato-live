#!/bin/sh
set -eu
if [ ! -f .env.compose ]; then
 umask 077
 printf 'POSTGRES_PASSWORD=%s\nJWT_SECRET=%s\nWEBHOOK_SECRET=%s\nENABLE_EVAL=true\nPORT=4318\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env.compose
fi
exec docker compose --project-name tomato-local --env-file .env.compose "$@"
