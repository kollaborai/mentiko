#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HELP_OUTPUT="$(HOME=/home/almazan/pr-chain/mentiko/work/scratch-home MENTIKO_GLOBAL_ROOT=/home/almazan/pr-chain/mentiko/work/scratch-227-root "$REPO_ROOT/bin/mentiko" --help)"

if ! grep -Fq 'mentiko decision import <artifact.json> --decision <id> --phase <phase>' <<<"$HELP_OUTPUT"; then
  printf '%s\n' 'missing decision import command from help' >&2
  exit 1
fi
if ! grep -Fq 'mentiko generation import <artifact.json> --job <id> --kind <kind>' <<<"$HELP_OUTPUT"; then
  printf '%s\n' 'missing generation import command from help' >&2
  exit 1
fi
printf '%s\n' 'mentiko help import commands: present'
