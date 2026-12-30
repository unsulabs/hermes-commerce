#!/bin/bash
set -euo pipefail
if [[ $(uname) == Darwin ]]; then
  exec /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))' "$@"
fi
exec "$@"
