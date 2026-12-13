#!/bin/zsh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="${MAINLINE_NODE:-$ROOT/.toolchain/node/bin/node}"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node)"
fi
exec "$NODE_BIN" "$ROOT/desktop/build-mac.mjs" "$@"
