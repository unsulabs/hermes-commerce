#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
work=$(mktemp -d /tmp/hc-kit.XXXXXX)
trap 'python3 -IB -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$work"' EXIT
export HC_HERMES_SRC="${HC_HERMES_SRC:-$(python3 -IB installer/detect.py source)}"
export HC_HERMES_PY="${HC_HERMES_PY:-$(python3 -IB installer/detect.py python)}"
bash installer/build.sh
(cd installer && GOPROXY=off GOTOOLCHAIN=local GOWORK=off go test -c -o "$work/check" .)
lab=(bash installer/guard.sh env -i PATH="$PATH" HOME="$work"
  HC_HERMES_PY="$HC_HERMES_PY" HC_HERMES_SRC="$HC_HERMES_SRC"
  HC_PG_BIN="${HC_PG_BIN:-$PWD/.local-data/tools/postgresql-18.7/bin}" HC_TEST_KIT="$work")
"${lab[@]}" python3 -IB installer/engine.py "$work/engine" --compile --cache "${HC_NPM_CACHE:-$HOME/.npm}"
"${lab[@]}" installer/build/lab-release --generate "$work/editor"
"${lab[@]}" installer/build/lab-release --root "$PWD" --engine "$work/engine" \
  --key "$work/editor/firmante.key" --out "$work/release" --version 0.1.0-lab.1
"${lab[@]}" "$work/check" -test.v -test.timeout 8m
