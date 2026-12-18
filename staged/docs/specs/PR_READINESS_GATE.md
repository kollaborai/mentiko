# Pull Request Readiness Gate

The `dod/ready-for-review` check reports whether a pull request meets the configured definition-of-done rules.

## Overview

The gate runs for pull request changes and state transitions. It evaluates the trusted base branch's configuration against pull request facts retrieved from GitHub. It does not check out or execute pull request code.

## Design

### Draft State

The `draft_state` rule fails while a pull request is a draft. GitHub's `ready_for_review` and `converted_to_draft` events cause the check to be recalculated after either state transition.

### Configuration

The `.github/pr-gates.toml` file enables the check by listing `draft_state` in `[pr_gates.dod].checks`. The workflow posts the result as `dod/ready-for-review`.

## Characteristics

### Advantages

- Drafts cannot appear ready for review in the DoD check.
- State changes recalculate readiness without requiring a new commit.
- Missing or changing draft-state data during collection fails closed.

### Limitations

- The check reports readiness; it does not change the pull request's draft status.
- Branch protection must separately require the checks that should block merging.

## Implementation

The `pr_gates_dod.py` collector reads the draft flag from the pull request API and verifies it did not change during collection. `evaluate` applies the configured `draft_state` rule and reports a failure for drafts.

## Schema

The rule consumes GitHub's boolean pull request `draft` field and stores it as `PRData.is_draft`.

## Location

- `.github/pr-gates.toml`
- `.github/workflows/pr-gates-dod.yml`
- `scripts/pr_gates_dod.py`
- `tests/test_pr_gates_draft_state.py`

## Monitoring

The `dod/ready-for-review` check run summary contains the failed `draft_state` item while a pull request is still a draft.

## Error Handling

Missing or inconsistent draft-state data fails collection rather than posting a readiness result based on stale state.

## Related

- [Pull request definition-of-done configuration](../../.github/pr-gates.toml)
