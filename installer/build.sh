#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export GOPROXY=off GOTOOLCHAIN=local GOWORK=off
umask 077
for cmd in hermes-comercio lab-release verify-lab; do
  src="./cmd/$cmd"
  if [[ $cmd == hermes-comercio ]]; then src=.; fi
  go build -trimpath -buildvcs=false -o "build/$cmd" "$src"
done
