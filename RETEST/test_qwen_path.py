"""Offline invariants for the S4 cache and output comparison."""

import copy
import hashlib
from collections import Counter
from unittest import TestCase

import bench
from qwen_path import cases, changed_outputs, validate


class PathTests(TestCase):
    def setUp(self):
        self.tasks = [
            dict(id=str(i), messages=[{"role": "user", "content": "test"}], max_tokens=1024)
            for i in range(12)
        ]
        self.rows = []
        for g, i, task in cases(self.tasks, "a"):
            self.rows.append(
                dict(
                    group=g,
                    case=i,
                    task=hashlib.sha256(bench.line(task).encode()).hexdigest(),
                    cached={"new": 0, "extend": 99}.get(g, 100),
                    prompt=100,
                    model="qwen",
                    tokens=3,
                    answer="hash",
                    finish="stop",
                )
            )

    def test_schedule(self):
        validate(self.rows, self.tasks, "a")
        self.assertEqual(
            Counter(r["group"] for r in self.rows), dict(new=12, rotate=36, restore=4, decode=12, extend=12)
        )
        self.assertEqual(self.tasks[0]["max_tokens"], 1024)
        self.assertEqual(len(self.tasks[0]["messages"]), 1)
        self.assertEqual(len({r["task"] for r in self.rows[:48]}), 12)
        self.assertEqual(len({r["task"] for r in self.rows[-16:-12]}), 1)

    def test_incomplete_or_wrong_tag(self):
        for rows, tag in [(self.rows[:-1], "a"), (self.rows, "b")]:
            with self.assertRaises(ValueError):
                validate(rows, self.tasks, tag)

    def test_cache(self):
        for index, value in [(0, 100), (12, 0), (50, 80), (-1, 100), (-1, 0)]:
            bad = copy.deepcopy(self.rows)
            bad[index]["cached"] = value
            with self.assertRaises(ValueError):
                validate(bad, self.tasks, "a")
            with self.assertRaises(ValueError):
                changed_outputs(bad, self.rows)

    def test_pairing(self):
        self.assertEqual(changed_outputs(self.rows, self.rows), [])
        for field in ("model", "task", "prompt"):
            bad = copy.deepcopy(self.rows)
            bad[0][field] = "changed"
            with self.assertRaises(ValueError):
                changed_outputs(bad, self.rows)
        for field in ("tokens", "answer", "finish"):
            bad = copy.deepcopy(self.rows)
            bad[7][field] = "changed"
            self.assertEqual(changed_outputs(bad, self.rows), [8])
