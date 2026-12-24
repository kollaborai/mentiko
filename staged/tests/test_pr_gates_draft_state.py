import dataclasses
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.pr_gates_dod import PRData, evaluate, load_config


class DraftStateGateTest(unittest.TestCase):
    def test_draft_pr_is_not_ready_until_marked_ready_for_review(self):
        root = Path(__file__).resolve().parents[1]
        config = load_config(root / ".github/pr-gates.toml")
        data = PRData(
            title="fix: example",
            body="Fixes #1",
            commits=(),
            changed_files=(),
            unresolved_threads=0,
            review_comment_bodies=(),
            default_branch="main",
            default_branch_head="base",
            merge_base_sha="base",
            commits_behind_base=0,
            pull_number=2,
            is_draft=True,
        )

        draft_report = evaluate(config, data)
        ready_report = evaluate(config, dataclasses.replace(data, is_draft=False))

        self.assertIn("draft_state", config.checks)
        self.assertEqual([name for name, _ in draft_report.failed], ["draft_state"])
        self.assertEqual(ready_report.failed, [])


if __name__ == "__main__":
    unittest.main()
