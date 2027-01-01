#!/bin/bash
# Run the two recovery scenarios against disposable clusters only.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
pg=${HC_PG_BIN:-$(dirname "$(command -v initdb || echo /missing/initdb)")}
if [[ "$pg" != /* || ! -x "$pg/initdb" || "$("$pg/initdb" --version)" != *" 18."* ]]; then
  echo 'Set HC_PG_BIN to the absolute PostgreSQL 18 bin directory.' >&2
  exit 1
fi
[[ -f apps/api/dist/commerce-service.js ]] || { echo 'Run npm run build first.' >&2; exit 1; }
root=$(mktemp -d /tmp/hc.XXXXXXXX)
cleanup() {
  if [[ -f "$root/data/postmaster.pid" ]]; then
    "$pg/pg_ctl" -D "$root/data" -m fast -w stop >/dev/null || return 1
  fi
  if [[ -n "$(find "$root" -name postmaster.pid -print -quit)" ]]; then
    echo "A test database may still be running in $root. Preserving the folder." >&2
    return 1
  fi
  python3 -IB -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$root"
}
trap cleanup EXIT
mkdir "$root/home" "$root/socket" "$root/artifacts"
export PATH="$pg:$PATH"
"$pg/initdb" -D "$root/data" --auth-local=trust --auth-host=reject --no-locale -E UTF8 >/dev/null
"$pg/pg_ctl" -D "$root/data" -l "$root/log" -o "-k $root/socket -p 55436 -h ''" -w start
env -i PATH="$PATH" USER="$(id -un)" HOME="$root/home" PG_BIN="$pg" \
  TEST_ARTIFACT_DIR="$root/artifacts" TEST_PGDATA="$root/data" \
  TEST_DATABASE_ADMIN_URL="postgresql:///postgres?host=$root/socket&port=55436" \
  NODE_OPTIONS="--require=./scripts/offline.cjs" \
  node --test --test-concurrency=1 tests/hermes/restore.test.mjs tests/hermes/desktop-production.test.mjs
