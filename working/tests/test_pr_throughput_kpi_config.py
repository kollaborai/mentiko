import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".github" / "scripts"))

from pr_throughput_kpi import ConfigError, parse_config  # noqa: E402


class KpiConfigTest(unittest.TestCase):
    def test_integer_limits_reject_boolean_values(self):
        for field in ("stale_days", "max_pages"):
            with self.subTest(field=field):
                with self.assertRaisesRegex(
                    ConfigError, rf"kpi\.{field} must be a positive integer"
                ):
                    parse_config({"kpi": {field: True}})


if __name__ == "__main__":
    unittest.main()
