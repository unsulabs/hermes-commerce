#!/bin/bash
set -euo pipefail
export HC_DESKTOP=0
if [[ ${1:-} == --desktop ]]; then
  export HC_DESKTOP=1
  shift
  case "${1:-}" in
    session|panel|escritorio|escritorio-go|ensayo|chat-openai)
      echo 'Action unavailable in Desktop. Use iniciar.sh --desktop.' >&2
      exit 2 ;;
  esac
fi
if [[ $# -lt 2 || "$2" != /* ]]; then
  echo 'Usage: bash installer/lab.sh [--desktop] preparar-cache|setup|setup-paquete|panel-web|panel-web-go|panel|chat-go|escritorio-go|escritorio|ensayo|doctor|start|stop|session|session-check|uninstall|login-config|maintenance|activate-recovery|rollback-recovery|resume-service|import|update|rollback /private/path [--descargar|launchd|systemd]' >&2
  exit 2
fi
cd "$(dirname "$0")"
umask 077
cache="${2%/}.npm"
if [[ "$1" == preparar-cache ]]; then
  if [[ $# != 3 || "$3" != --descargar ]]; then
    echo "Add --descargar to approve fetching dependencies from registry.npmjs.org." >&2
    exit 2
  fi
  exec env -i PATH="$PATH" HOME=/var/empty python3 -IB cache.py "$cache" --descargar
fi
if [[ -d "$cache" && ! -L "$cache" && -O "$cache" ]]; then
  export HC_NPM_CACHE="$cache"
fi
export HC_HERMES_SRC="${HC_HERMES_SRC:-$(python3 -IB detect.py source)}"
export HC_HERMES_PY="${HC_HERMES_PY:-$(python3 -IB detect.py python)}"
[[ -n "$HC_HERMES_SRC" && -n "$HC_HERMES_PY" ]] || exit 2
export HC_PG_BIN="${HC_PG_BIN:-${PG_BIN:-$PWD/../.local-data/tools/postgresql-18.7/bin}}"
if [[ "$1" == chat-go || "$1" == escritorio-go || "$1" == panel-web-go ]]; then
  exec python3 -IB flash.py "$@"
elif [[ "$1" == setup-paquete ]]; then
  for program in hermes-comercio lab-release verify-lab; do
    if [[ ! -f build/GO-LICENSE || ! -x build/$program || -L build/$program ]]; then
      echo "Verified executable missing for this platform. Check the release before continuing." >&2
      exit 2
    fi
  done
  shift
  set -- setup "$@"
elif [[ "$1" == setup || ( "$1" == update && ! -f build/GO-LICENSE ) ]]; then
  if [[ -f build/GO-LICENSE ]]; then
    echo "Verify the package signature before using setup-paquete. Use the source release to build locally." >&2
    exit 2
  fi
  bash build.sh
fi
exec bash guard.sh env -i PATH="$PATH" HC_LOOPBACK_GUARD=1 HC_DESKTOP="$HC_DESKTOP" HC_NPM_CACHE="${HC_NPM_CACHE:-$HOME/.npm}" HC_PG_BIN="$HC_PG_BIN" HC_HERMES_PY="$HC_HERMES_PY" HC_HERMES_SRC="$HC_HERMES_SRC" python3 -IB lab.py "$@"
