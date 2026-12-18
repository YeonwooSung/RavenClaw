#!/usr/bin/env bash
# Targeted unit suites only. Never `bun test` with no args (full-repo Docker hang).
set -euo pipefail
cd "$(dirname "$0")/.."
test_home=$(mktemp -d)
trap 'rm -rf "$test_home"' EXIT
export HOME="$test_home"
export RAVENCLAW_HOME="$test_home/.ravenclaw"

bun test packages/core
bun test packages/cli
bun test packages/providers
bun test packages/ads
bun test packages/sdk
bun test packages/acp
bun test packages/tui-opentui
bun test packages/durable
bun test scripts/benchmark.test.ts
