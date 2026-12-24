#!/usr/bin/env bash
# Targeted unit suites only. Never `bun test` with no args (full-repo Docker hang).
set -euo pipefail
cd "$(dirname "$0")/.."
test_home=$(mktemp -d)
trap 'rm -rf "$test_home"' EXIT
export HOME="$test_home"
export RAVENCLAW_HOME="$test_home/.ravenclaw"

# Every group runs even if an earlier one failed.
failed=''
for group in \
  packages/core \
  packages/cli \
  packages/providers \
  packages/ads \
  packages/sdk \
  packages/acp \
  packages/tui-opentui \
  packages/durable \
  scripts/benchmark.test.ts
do
  bun test "$group" || failed="$failed $group"
done

if [ -n "$failed" ]; then
  echo "Failed test groups:$failed" >&2
  exit 1
fi
