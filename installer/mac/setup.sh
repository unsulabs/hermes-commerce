#!/bin/bash
set -eu
umask 077
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cd "$(dirname "$0")/../.."
base="$HOME/.hermes-comercio"
[[ -d "$HOME/.hermes/hermes-agent/apps/desktop/release/mac-arm64/Hermes.app" ]] || exit 11
python3 -IB installer/detect.py python >/dev/null || exit 11
[[ $(node -v) == v26.* ]] && command -v npm >/dev/null || exit 12
for bin in /opt/homebrew/opt/postgresql@18/bin /usr/local/opt/postgresql@18/bin /Library/PostgreSQL/18/bin /Applications/Postgres.app/Contents/Versions/18/bin; do
  if [[ -x "$bin/postgres" && $("$bin/postgres" --version) == *" 18."* ]]; then
    export HC_PG_BIN="$bin"
    break
  fi
done
[[ -n ${HC_PG_BIN:-} ]] || exit 13
if [[ ! -f "$base/desktop-instance.id" ]]; then
  [[ ! -e "$HOME/.hermes/profiles/comercio" ]] || exit 17
  printf 'INSTALL\nDOWNLOAD\n6\n' | bash iniciar.sh --desktop "$base" || exit 14
  [[ -f "$base/desktop-instance.id" ]] || exit 14
fi
python3 -IB installer/native_service.py install "$base" --pg-bin "$HC_PG_BIN" || exit 15
opts=()
if [[ $1 == go ]]; then opts+=(--go); fi
python3 -IB installer/native_profile.py "$base" ${opts[@]+"${opts[@]}"} || exit 16
