#!/bin/sh
set -eu
# A distinct recovery database preserves the source and earlier rehearsals.
target="tomato_restore_$(openssl rand -hex 5)"
scripts/compose.sh exec -T db createdb -U tomato "$target"
scripts/compose.sh exec -T db pg_dump -U tomato -Fc --no-owner tomato | scripts/compose.sh exec -T db pg_restore -U tomato --exit-on-error --no-owner -d "$target"
scripts/compose.sh exec -T db psql -U tomato -d "$target" -At -c 'SELECT count(*) FROM orders'
scripts/compose.sh exec -T db psql -U tomato -d "$target" -f - < db/invariants.sql
