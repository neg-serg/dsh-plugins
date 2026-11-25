#!/usr/bin/env bash
# Point node_modules/@deepseek-ai at the harness the host runs, so the plugin
# suites resolve their `@deepseek-ai/*` peers locally without network access.
#
# ESM ignores NODE_PATH: the link has to sit at the repository root, where the
# resolution walk from plugins/<name>/ finds it. CI creates the same link from
# an npm install instead (see .github/workflows/ci.yml).
#
# DSH_PEERS overrides the discovery when the harness tree lives elsewhere.
set -euo pipefail

cd "$(dirname "$0")/.."

if [ -e node_modules/@deepseek-ai ]; then
  echo "peers: node_modules/@deepseek-ai already present"
  exit 0
fi

if [ -n "${DSH_PEERS:-}" ]; then
  peers="$DSH_PEERS"
else
  dsh_bin="$(command -v dsh || true)"
  [ -n "$dsh_bin" ] || {
    echo "peers: dsh is not on PATH; set DSH_PEERS to the @deepseek-ai tree" >&2
    exit 1
  }
  # The installed `dsh` is a wrapper: its `exec` line names the harness package,
  # and that package carries the nested @deepseek-ai tree. The wrapper itself has
  # only bin/, so readlink alone would land one level too high.
  resolved="$(readlink -f "$dsh_bin")"
  store="$(sed -n 's|^exec \([^ ]*\)/bin/dsh.*|\1|p' "$resolved" | head -1)"
  [ -n "$store" ] || store="$(dirname "$(dirname "$resolved")")"
  peers="$store/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai"
fi

[ -d "$peers" ] || {
  echo "peers: no @deepseek-ai tree at $peers" >&2
  echo "peers: set DSH_PEERS to the tree, or install @deepseek-ai/dsh from npm" >&2
  exit 1
}

mkdir -p node_modules
ln -sfn "$peers" node_modules/@deepseek-ai
echo "peers: node_modules/@deepseek-ai -> $peers"
