import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from unittest import TestCase, skipUnless

import qwen_ple


class PooledTests(TestCase):
    def test_validate_order_and_duplicates(self):
        with self.assertRaises(ValueError):
            qwen_ple.load([Path("a")] * 4, "test")

    def test_first_token_excluded_per_response(self):
        rows = [dict(first=1, seconds=2, tokens=11), dict(first=2, seconds=4, tokens=41)]
        wall, p50, p95, rate = qwen_ple.stats(rows)
        self.assertEqual((wall, p50, p95), (6, 1500, 1950))
        self.assertAlmostEqual(rate, 50 / 3)


@skipUnless(shutil.which("node"), "requires Node for Pi")
class ProfileTests(TestCase):
    def test_local_install_and_protect_existing_config(self):
        installer = Path(__file__).resolve().parents[1] / "REngine/pi/install.mjs"
        with tempfile.TemporaryDirectory() as d:
            config = Path(d) / "models.json"
            original = {"providers": {"original": {"models": []}}}
            config.write_text(json.dumps(original))

            def run():
                return subprocess.run(
                    ["node", str(installer), "--on-demand"],
                    env=dict(os.environ, PI_CODING_AGENT_DIR=d),
                    capture_output=True,
                    timeout=15,
                )

            self.assertEqual(run().returncode, 0)
            updated = json.loads(config.read_bytes())
            self.assertEqual(updated["providers"]["original"], original["providers"]["original"])
            model = updated["providers"]["rengine-3090"]["models"][0]
            levels = model["samplingParamsByThinkingLevel"]
            self.assertFalse(levels["off"]["enable_thinking"])
            self.assertEqual(levels["xhigh"]["thinking_budget_tokens"], 65000)
            self.assertGreaterEqual(levels["xhigh"]["max_tokens"], 66536)
            self.assertTrue((Path(d) / "extensions/rengine-local.js").is_file())
            self.assertEqual(run().returncode, 0)
            self.assertEqual(len(list(Path(d).glob("models.json.before-*"))), 1)
            model["name"] = "Customized"
            previous = json.dumps(updated)
            config.write_text(previous)
            self.assertNotEqual(run().returncode, 0)
            self.assertEqual(config.read_text(), previous)
