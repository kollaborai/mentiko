#!/bin/bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

run_init() {
  local project_dir="$1"
  local output_file="$2"
  if HOME="$TEST_ROOT/home" \
      MENTIKO_ROOT="$TEST_ROOT/runtime" \
      MENTIKO_GLOBAL_ROOT="$TEST_ROOT/global" \
      MENTIKO_CODE_ROOT="$REPO_ROOT" \
      bash "$REPO_ROOT/bin/mentiko" init "$project_dir" >"$output_file" 2>&1; then
    echo "✖ mentiko init succeeded despite an existing user file" >&2
    cat "$output_file" >&2
    return 1
  fi
  if ! grep -qi 'already exists' "$output_file"; then
    echo "✖ mentiko init did not explain the existing file conflict" >&2
    cat "$output_file" >&2
    return 1
  fi
}

mkdir -p "$TEST_ROOT/chain-project"
printf 'user chain data\n' > "$TEST_ROOT/chain-project/chain.json"
run_init "$TEST_ROOT/chain-project" "$TEST_ROOT/chain-output"
if [[ "$(cat "$TEST_ROOT/chain-project/chain.json")" != 'user chain data' ]]; then
  echo "✖ mentiko init changed an existing chain.json" >&2
  exit 1
fi

mkdir -p "$TEST_ROOT/spec-project/agents/my-agent"
printf 'user spec data\n' > "$TEST_ROOT/spec-project/agents/my-agent/spec.md"
run_init "$TEST_ROOT/spec-project" "$TEST_ROOT/spec-output"
if [[ "$(cat "$TEST_ROOT/spec-project/agents/my-agent/spec.md")" != 'user spec data' ]]; then
  echo "✖ mentiko init changed an existing agent spec" >&2
  exit 1
fi

echo "✔ mentiko init preserves existing project files and reports the conflict"
