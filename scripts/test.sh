#!/usr/bin/env bash
# Run the plugin functional suites.
#
# The suites import `@deepseek-ai/*` peers from the harness, so the repository
# root needs `node_modules/@deepseek-ai`: scripts/peers.sh creates it from the
# harness the host runs, and CI provides it from npm. Without the peers the
# suites die with ERR_MODULE_NOT_FOUND instead of failing an assertion.
set -uo pipefail

cd "$(dirname "$0")/.."

if [ ! -e node_modules/@deepseek-ai ]; then
  bash scripts/peers.sh || exit 1
fi

fail=0
ran=0
for dir in plugins/*/; do
  name="$(basename "$dir")"
  [ -f "$dir/test.mjs" ] || continue
  echo "== $name"
  ran=$((ran + 1))
  if ! ( cd "$dir" && node test.mjs ); then
    fail=1
  fi
done

echo "ran $ran suite(s)"
exit "$fail"
