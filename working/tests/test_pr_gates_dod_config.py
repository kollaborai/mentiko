import tempfile
import unittest
from pathlib import Path

from scripts.pr_gates_dod import ConfigError, load_config


class DodConfigTest(unittest.TestCase):
    def test_enabled_requires_a_toml_boolean(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = Path(temp_dir) / "pr-gates.toml"
            path.write_text('[pr_gates.dod]\nenabled = "false"\n')

            with self.assertRaisesRegex(
                ConfigError, "pr_gates.dod.enabled must be a boolean"
            ):
                load_config(path)

    def test_enabled_accepts_toml_booleans(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = Path(temp_dir) / "pr-gates.toml"
            for value, expected in (("false", False), ("true", True)):
                with self.subTest(value=value):
                    path.write_text(f"[pr_gates.dod]\nenabled = {value}\n")
                    self.assertEqual(load_config(path).enabled, expected)


if __name__ == "__main__":
    unittest.main()
