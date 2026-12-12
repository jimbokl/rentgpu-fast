"""Offline checks for the fixed-output generation benchmark."""

from unittest import TestCase

import bench
import qwen_decode as d


class DecodeTests(TestCase):
    def setUp(self):
        task = {"id": "a", "messages": [{"role": "user", "content": "test"}]}
        self.cases = [("code", task)]
        self.rows = [
            dict(
                model="qwen",
                id="a",
                group="code",
                task=d.digest(bench.line(task)),
                iteration=i,
                answer="abc",
                tokens=11,
                finish="stop",
                prompt=20,
                cached=20,
                elapsed=1 + i,
                first=0.25,
            )
            for i in range(2)
        ]

    def test_pooled_rate_excludes_first_token_and_ttft(self):
        d.validate(self.rows, self.cases, 2)
        self.assertAlmostEqual(d.rate(self.rows), 20 / 2.5)
        self.assertEqual(d.compare(self.rows, self.rows), [])

    def test_refuse_different_or_incomplete_contexts(self):
        for field in ("cached", "model", "task", "prompt", "iteration"):
            rows = [self.rows[0], dict(self.rows[1], **{field: 99})]
            with self.assertRaises(ValueError):
                d.compare(rows, self.rows)
        with self.assertRaises(ValueError):
            d.validate(self.rows[:1], self.cases, 2)

    def test_no_speed_claim_on_changed_outputs(self):
        for field in ("answer", "finish", "tokens"):
            rows = [self.rows[0], dict(self.rows[1], **{field: 99})]
            self.assertEqual(d.compare(rows, self.rows), [2])
            with self.assertRaises(ValueError):
                d.validate(rows, self.cases, 2)

    def test_refuse_unusable_timing(self):
        for key, value in [("cached", 19), ("elapsed", 0.1), ("tokens", 1), ("first", 0)]:
            with self.assertRaises(ValueError):
                d.validate([dict(row, **{key: value}) for row in self.rows], self.cases, 2)
