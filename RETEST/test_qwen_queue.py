import json
from pathlib import Path
import unittest

import qwen_queue as q


class QueueTest(unittest.TestCase):
    def setUp(self):
        self.sample = dict(
            uid="abcd",
            task="f" * 64,
            output="e" * 64,
            token_digest="9" * 16,
            tokens=36,
            prompt=400,
            cached=400,
            finish="stop",
            group="solo",
            slot=0,
            kind="code",
            first=0.1,
            seconds=2,
            queued=0.04,
            offset=0.01,
            switches=0,
        )

    def test_compare(self):
        q.compare([self.sample], [dict(self.sample, uid="ef", seconds=3)])
        for key, value in [
            ("tokens", 34),
            ("finish", "length"),
            ("token_digest", "1" * 16),
            ("task", "0" * 64),
            ("output", "1" * 64),
            ("cached", 0),
            ("switches", 2),
            ("queued", 0.7),
            ("seconds", float("inf")),
            ("first", float("nan")),
        ]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                q.compare([self.sample], [dict(self.sample, **{key: value})])

    def test_missing_and_duplicate(self):
        with self.assertRaises(ValueError):
            q.validate([])
        with self.assertRaises(ValueError):
            q.validate([dict(self.sample, group="mixed")])
        with self.assertRaises(ValueError):
            q.validate([self.sample, self.sample])

    def test_interleaving(self):
        log = """yield id=abcd switch=1 generated=10 bytes=400
yield id=abcd switch=2 generated=31 bytes=440
token_check id=mnop tokens=15 digest=9999999999999999
chat id=abcd completion=36 queued_s=0.019
token_check id=abcd tokens=36 digest=0000000000000000
chat id=mnop completion=15 queued_s=0.400"""
        a, b = self.sample.copy(), dict(self.sample, uid="mnop", tokens=15)
        q.annotate([a, b], log)
        self.assertEqual((a["switches"], a["queued"], a["token_digest"]), (2, 0.019, "0" * 16))
        self.assertEqual((b["switches"], b["queued"]), (0, 0.4))
        with self.assertRaises(ValueError):
            q.annotate([a], log.replace("tokens=36", "tokens=37"))

    def test_distinct_inputs(self):
        self.assertNotEqual(q.task("m", 1, "code", 2), q.task("m", 2, "code", 2))
        self.assertIn("tools", q.task("m", 1, "tool", 0))
        self.assertEqual(q.task("m", 1, "think", 2)["thinking_budget_tokens"], 512)

    def test_published_replays(self):
        root = Path(__file__).parent / "reports" / "3090" / "sprint3"
        control = json.loads((root / "fifo2.json").read_text())
        self.assertEqual(len(control), 21)
        self.assertFalse(any(row["switches"] for row in control))
        for name in ("q350a", "q350b"):
            candidate = json.loads((root / f"{name}.json").read_text())
            q.compare(control, candidate)
            for group in ("mixed", "pair", "busy"):
                self.assertTrue(any(r["switches"] for r in candidate if r["group"] == group))
