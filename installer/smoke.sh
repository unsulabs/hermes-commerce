#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export HC_HERMES_SRC="${HC_HERMES_SRC:-$(python3 -IB detect.py source)}"
export HC_HERMES_PY="${HC_HERMES_PY:-$(python3 -IB detect.py python)}"
[[ -n "$HC_HERMES_SRC" && -n "$HC_HERMES_PY" ]] || exit 2
export HC_PG_BIN="${HC_PG_BIN:-${PG_BIN:-$PWD/../.local-data/tools/postgresql-18.7/bin}}"
export GOPROXY=off GOTOOLCHAIN=local GOWORK=off
test -x "$HC_PG_BIN/initdb"
test -f ../apps/api/dist/comercio.js
umask 077
go test -count=1 ./...
bash build.sh
exec bash guard.sh env -i PATH="$PATH" HC_NPM_CACHE="${HC_NPM_CACHE:-$HOME/.npm}" HC_PG_BIN="$HC_PG_BIN" HC_HERMES_PY="$HC_HERMES_PY" HC_HERMES_SRC="$HC_HERMES_SRC" python3 -IB smoke.py
