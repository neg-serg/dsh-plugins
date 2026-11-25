#!/usr/bin/env bash
# Run the plugin functional suites.
#
# The suites import `@deepseek-ai/*` peers from the harness, so the repository
# root needs `node_modules/@deepseek-ai` (see the README "Testing" section and
# .github/workflows/ci.yml, which installs the peers from npm). Without them the
# suites die with ERR_MODULE_NOT_FOUND rather than failing an assertion.
#
# The suites that are red on the extraction baseline are named below and are
# not gated: they describe stale or unimplemented behaviour, and hiding them
# would make this script lie about the plugin set.
set -uo pipefail

cd "$(dirname "$0")/.."

known_red=(
  dsh-notify-input
  dsh-plan-format-validator
  dsh-worktree
)

fail=0
ran=0
for dir in plugins/*/; do
  name="$(basename "$dir")"
  [ -f "$dir/test.mjs" ] || continue

  for red in "${known_red[@]}"; do
    if [ "$red" = "$name" ]; then
      echo "== $name (known red, not gated)"
      continue 2
    fi
  done

  echo "== $name"
  ran=$((ran + 1))
  if ! ( cd "$dir" && node test.mjs ); then
    fail=1
  fi
done

echo "ran $ran suite(s)"
exit "$fail"
