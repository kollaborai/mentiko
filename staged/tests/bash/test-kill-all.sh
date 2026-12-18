#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
kill_all_body="$(awk '
    /^    kill-all\)/ { in_case = 1; next }
    in_case && /^        ;;$/ { exit }
    in_case { sub(/^        /, ""); print }
' "$ROOT/bin/mentiko")"

if [[ -z "$kill_all_body" ]]; then
    echo "FAIL: could not read kill-all command body"
    exit 1
fi

if output="$(bash -c '
    set -euo pipefail
    transport_list_sessions() { printf "first\\nsecond\\n"; }
    transport_kill_session() { printf "killed %s\\n" "$1"; }
    eval "$1"
' _ "$kill_all_body")"; then
    status=0
else
    status=$?
fi

expected=$'killed first\nkilled second\n  killed 2 sessions'
if [[ "$status" -eq 0 && "$output" == "$expected" ]]; then
    echo "PASS: kill-all removes both sessions and reports the count"
else
    printf 'FAIL: kill-all exit=%s output=%q\n' "$status" "$output"
    exit 1
fi
