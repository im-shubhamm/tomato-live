#!/bin/sh
set -eu
scripts/compose.sh run --rm --no-deps -v "$PWD/scripts:/app/scripts:ro" -v "$PWD/docs:/app/docs" --entrypoint node api scripts/plan.cjs
