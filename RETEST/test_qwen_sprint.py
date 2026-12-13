"""Offline checks for sprint data, round accounting and the PolyStrata protocol."""

import io
import tempfile
from contextlib import redirect_stdout
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

import bench
import prepare
import poly_decode as poly
import qwen_sprint as sprint


class SeriesTests(TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.a, self.b = [Path(folder.name) / x for x in ("a", "b")]
        self.rows = [
            dict(
                model="qwen",
                id=str(i),
                group=g,
                iteration=j,
                task=str(i),
                answer="ok",
                finish="stop",
                tokens=3,
                prompt=12,
                cached=12,
                elapsed=2,
                first=1,
            )
            for i, g in enumerate(["prose", "analysis", "code"] + ["RE"] * 5)
            for j in range(2)
        ]
        self.a.write_text("".join(map(bench.line, self.rows)))
        self.b.write_text("".join(map(bench.line, self.rows[::2])))

    @patch("bench.ask", side_effect=AssertionError("must not send requests"))
    def test_analysis_is_offline(self, ask):
        with self.assertRaises(FileNotFoundError):
            sprint.compare([self.a, self.a.with_name("missing")])
        with self.assertRaises(ValueError):
            sprint.compare([self.a, self.b])
        with redirect_stdout(io.StringIO()):
            sprint.compare([self.a, self.b], 1)
        ask.assert_not_called()

    def test_holdout_uses_unseen_sources_once(self):
        tasks = [dict(cluster=i // 2) for i in range(382)]
        ids = [row["cluster"] for row in prepare.holdout(tasks)]
        self.assertEqual(len(set(ids)), 60)
        self.assertFalse(set(ids) & (set(range(15)) | {18, 23}))
        with self.assertRaises(ValueError):
            prepare.holdout(tasks[:40])
        with self.assertRaises(ValueError):
            prepare.holdout(tasks[:2] * 200)

    def test_refuse_changed_outputs_and_partial_files(self):
        self.b.write_text("".join(map(bench.line, self.rows[:-1])))
        with self.assertRaises(ValueError):
            sprint.read_run(self.b)
        self.b.write_text("".join(map(bench.line, self.rows)).replace('"ok"', '"no"'))
        with self.assertRaisesRegex(ValueError, "changed answers"):
            sprint.compare([self.a, self.b])
        with self.assertRaises(ValueError):
            sprint.compare([self.a, self.a])

    def test_trace_accounts_for_anchor_and_excludes_warmup(self):
        req = [
            "[rengine:round] k=1 n=1 accepted=1 emitted=2 draft_us=1 verify_us=2",
            "[rengine:end] generated=3",
        ]
        records = sprint.parse_trace(req * 3, self.rows[:2])
        self.assertEqual(len(records), 2)
        self.assertEqual(records[0]["rounds"][0]["n"], 1)
        for incomplete in [req * 2, req * 4, req * 3 + req[:1], [req[0], *req] * 3]:
            with self.assertRaises(ValueError):
                sprint.parse_trace(incomplete, self.rows[:2])


class PolyTests(TestCase):
    def engine(self, text):
        class Pipe:
            stdin = io.StringIO()
            stdout = io.StringIO(text)

        return Pipe()

    def test_greedy_tokens(self):
        p = self.engine(
            "RESUME 1\nT 9\nT 42\nDONE 2 3 10.1 3.2 stop 1 4 1 2 2 0 0 0 2 0\n"
        )
        ids, stats = poly.generate(p, [1, 2, 3], 8)
        self.assertEqual(ids, [9, 42])
        self.assertEqual(p.stdin.getvalue(), "GEN 8 temperature=0 1,2,3\n")
        self.assertEqual(stats["usage"]["prompt_tokens_details"]["cached_tokens"], 1)
        self.assertEqual(stats["timings"]["draft_n_accepted"], 1)

    def test_invalid_engine_counters(self):
        for line in ["DONE 1 1", "DONE 1 1 1 1 stop 1 2 3", "DONE 1 1 1 1 stop 4 2 1"]:
            with self.assertRaises(ValueError):
                poly.generate(self.engine("T 1\n" + line + "\n"), [1], 2)

    def test_truncated_or_rejected_requests(self):
        with self.assertRaises(ValueError):
            poly.generate(self.engine("T 1\nDONE 2 3 1 1 stop 1 4 0\n"), [1, 2, 3], 2)
        for text in ["ERR bad request\n", "T 1\n"]:
            with self.assertRaises(RuntimeError):
                poly.generate(self.engine(text), [1], 2)
