"""Run with python -m unittest -v after python prepare.py. No server needed."""

import argparse
import collections
import hashlib
import json
import tempfile
from pathlib import Path
from unittest import TestCase, mock

import bench
import fresh
import matrix
import prepare
import prompt
import report
import retest
import shell_ab
import shell_report


def response(chunks):
    r = mock.MagicMock()
    r.ok = True
    r.iter_lines.return_value = iter(chunks)
    r.__enter__.return_value = r
    return r


def event(obj):
    return b"data: " + json.dumps(obj).encode()


class Fixtures(TestCase):
    def test_series(self):
        for suite, count in (("daily", 3), ("series", 6)):
            args = argparse.Namespace(
                suite=suite, name="run", against=Path("reports/3090/qwen.metrics.jsonl")
            )
            jobs = list(retest.plan(args))
            self.assertEqual(len(jobs), count)
            for job in jobs:
                self.assertTrue(job.against.is_file())
                expected = job.name + ("-repair" if job.suite == "local-repair" else "")
                self.assertEqual(job.against.name, "qwen" + expected[3:] + ".metrics.jsonl")

    def test_weighted_server_timing(self):
        rows = bench.read(Path("reports/3090/qwen-daily.metrics.jsonl"))[:2]
        self.assertIsNone(report.metrics(rows)["draft_pct"])
        rows[0].update(prefill_tokens=40, prefill_ms=10, draft_tokens=10, draft_accepted=1)
        rows[1].update(prefill_tokens=10, prefill_ms=90, draft_tokens=90, draft_accepted=49)
        self.assertEqual(report.metrics(rows)["draft_pct"], 50)
        self.assertEqual(report.metrics(rows)["prefill_s"], 500)
        rows[1]["turns"] = 2
        self.assertIsNone(report.metrics(rows)["draft_pct"])
        self.assertIsNone(report.metrics(rows)["prefill_s"])

    def test_shell_balanced_order(self):
        items = list(shell_ab.sequence([{"id": "a"}, {"id": "b"}]))
        self.assertEqual(len(items), 8)
        self.assertEqual([x[2] for x in items[:4]], ["direct", "rengine", "rengine", "direct"])
        rows = [
            dict(
                id=t["id"],
                cluster=t["id"],
                rep=r,
                client=c,
                position=p,
                strict=True,
                seconds=1,
                wall=1 + (0.01 if c == "rengine" else 0),
                ttft=0.1,
                wall_first=0.1,
                cached_tokens=0,
                input_tokens=10,
                tokens=50,
                identical=True,
            )
            for r, t, c, p in items
        ]
        self.assertAlmostEqual(shell_report.interval(rows)[0], 10)
        self.assertIn("4/4 pairs", shell_report.table(rows))
        with self.assertRaises(ValueError):
            shell_report.table(rows[:-1])
        with self.assertRaises(ValueError):
            shell_report.table(rows + [rows[0]])

    def test_sizes_and_ids(self):
        t = bench.read(Path("data/tasks.jsonl"))
        self.assertEqual(len(report.index(t)), 385)
        self.assertEqual(
            collections.Counter(x["suite"] for x in t),
            dict(zerocontam=118, humaneval_track_b=164, mbpp=100, rentgpu=3),
        )
        self.assertEqual(len({x["cluster"] for x in t[:-3]}), 323)
        self.assertEqual(bench.read(Path("data/quick.jsonl")), t[:30])
        self.assertEqual(bench.read(Path("data/smoke.jsonl")), t[:6])
        self.assertTrue(
            all("Target C signature (must match exactly)" not in x["messages"][1]["content"] for x in t[:-3])
        )

    def test_recover_prompt(self):
        rows = bench.read(Path("data/fresh.jsonl"))
        local = report.index(bench.read(Path("data/local.jsonl")))
        for row in rows:
            self.assertEqual(
                prompt.build(row["ghidra_pseudo"], row["asm"], row["arch"]), local[row["task_id"]]["messages"]
            )
        for bad in ["", "text\x00"]:
            with self.assertRaises(ValueError):
                prompt.build(bad)

    def test_controls(self):
        for name, total in [("reference", 15948), ("reference-local", 1152)]:
            refs = bench.read(prepare.FIXTURES / (name + ".jsonl"))
            self.assertEqual(sum(r["valid"] for r in refs), total)
            self.assertTrue(all(r["passed"] or r["unit"] == "pass" for r in refs))
            cached = {hashlib.sha256(p.read_bytes()).hexdigest() for p in Path("data/oracle").glob("*.json")}
            self.assertTrue(all(x["oracle"] in cached for x in refs))

    def test_local(self):
        local = bench.read(Path("data/local.jsonl"))
        self.assertEqual(len(local), 36)
        self.assertEqual(len({x["cluster"] for x in local}), 12)
        self.assertEqual(len(fresh.functions(20261212)), 12)
        self.assertNotEqual(fresh.functions(0), fresh.functions(1))
        self.assertEqual(set(fresh.functions(0)), set(fresh.PURPOSES))
        keys = json.loads(Path("data/purpose-key.json").read_bytes())
        self.assertEqual({x["id"] for x in bench.read(Path("data/purpose.jsonl"))}, set(keys))

    def test_glitch_in_binary(self):
        with self.assertRaises(ValueError):
            fresh.extract_elf(b"not an ELF")

    def test_replay(self):
        self.assertEqual(
            json.loads(Path("../benchmarks/coding-replay.json").read_bytes()),
            json.loads(Path("data/coding-replay.json").read_bytes()),
        )


class Streaming(TestCase):
    task = dict(id="item", max_tokens=42, messages=[{"role": "user", "content": "test"}])
    events = [
        event({"choices": [{"delta": {"reasoning_content": "hidden"}}]}),
        event({"choices": [{"delta": {"content": "int x;"}, "finish_reason": "stop"}]}),
        event({"choices": [], "usage": {"completion_tokens": 11, "prompt_tokens": 4}}),
        b"data: [DONE]",
    ]

    def test_stream(self):
        for backend, thinking, effort in [
            ("rosetta", True, 0.95),
            ("rosetta", False, 0),
            ("generic", False, None),
        ]:
            with mock.patch("bench.requests.post", return_value=response(self.events)) as post:
                a = bench.ask("http://localhost/v1", "test", self.task, backend, thinking)
                body = post.call_args.kwargs["json"]
                self.assertEqual(body.get("chat_template_kwargs", {}).get("reasoning_effort"), effort)
                self.assertNotIn("id", body)
                self.assertEqual(a["text"], "int x;")
                self.assertLessEqual(a["ttft"], a["text_s"])
                self.assertEqual(a["usage"]["completion_tokens"], 11)

    def test_deep_budget(self):
        deep = bench.read(Path("data/think65.jsonl"))
        self.assertEqual(len(deep), 24)
        for backend in ("qwen", "rosetta"):
            with mock.patch("bench.requests.post", return_value=response(self.events)) as post:
                bench.ask("http://localhost/v1", "test", deep[0], backend, True)
                body = post.call_args.kwargs["json"]
                self.assertEqual((body["thinking_budget_tokens"], body["max_tokens"]), (65000, 66536))
                self.assertTrue(body["chat_template_kwargs"]["enable_thinking"])

    def test_truncated_or_errored(self):
        for chunks in (self.events[:-1], self.events[:2] + self.events[-1:], [event({"error": "gone"})]):
            with (
                mock.patch("bench.requests.post", return_value=response(chunks)),
                self.assertRaises(RuntimeError),
            ):
                bench.ask("http://localhost/v1", "id", self.task, "generic")

    def test_resume_and_prevent_mixing(self):
        with (
            tempfile.TemporaryDirectory() as d,
            mock.patch("bench.OUT", Path(d)),
            mock.patch("bench.snapshot", return_value="fake"),
            mock.patch("bench.requests.post", return_value=response(self.events)) as post,
        ):
            bench.run([self.task], "test", "generic", "http://localhost/v1", "my-model")
            bench.run([self.task], "test", "generic", "http://localhost/v1", "my-model")
            self.assertEqual(post.call_count, 1)
            with self.assertRaises(ValueError):
                bench.run([self.task], "test", "generic", "http://localhost/v1", "different")
            with self.assertRaises(ValueError):
                bench.run(
                    [dict(self.task, max_tokens=1)], "test", "generic", "http://localhost/v1", "my-model"
                )

    def test_bad_labels(self):
        for bad in ["../out", "a/b", "a:b", ""]:
            with self.assertRaises(ValueError):
                bench.run([self.task], bad, "generic", "http://localhost/v1", "m")

    def test_interrupted_write(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "trial.jsonl"
            for suffix in (b"", b"\r\n{", b"\n"):
                f.write_bytes(b'{"id":1}' + suffix)
                self.assertEqual(bench.read_log(f), [{"id": 1}])
                self.assertTrue(f.read_bytes().endswith(b"\n"))
            self.assertEqual(f.with_suffix(".partial").read_bytes(), b"{")
            f.write_bytes(b'invalid\n{"id":2}\n')
            with self.assertRaises(json.JSONDecodeError):
                bench.read_log(f)


class Comparison(TestCase):
    base = dict(id="1", hash="abc", cluster="x", oracle="keep", strict=True)

    def test_matching(self):
        for bad in (
            dict(hash="def"),
            dict(oracle="changed"),
            dict(id="other"),
            dict(strict=None),
            dict(cluster="z"),
        ):
            with self.assertRaises(ValueError):
                report.paired([self.base], [dict(self.base, **bad)])
        with self.assertRaises(ValueError):
            report.index([self.base, self.base])

    def test_matrix(self):
        r = dict(
            self.base,
            model="A",
            workers=1,
            turns=1,
            suite="local",
            opt="O0",
            tokens=3,
            ttft=0.5,
            finish="stop",
            seconds=2,
        )
        fast = dict(r, model="B", seconds=1)
        table = matrix.table({"old": [r], "fast": [fast]})
        self.assertLess(table.index("| fast |"), table.index("| old |"))
        for bad in [dict(workers=2), dict(turns=3), dict(oracle="new")]:
            with self.assertRaises(ValueError):
                matrix.table({"old": [r], "bad": [dict(fast, **bad)]})

    def test_grouped(self):
        a = [dict(self.base, id=str(i)) for i in range(3)]
        b = [dict(x, strict=False) for x in reversed(a)]
        pair = report.paired(a, b, iterations=50)
        self.assertEqual((pair["only_a"], pair["clusters"], pair["pp"], pair["low"]), (3, 1, -100, -100))

    def test_cutoffs(self):
        self.assertEqual(report.percentile([None, 1, 3], 0.5), 2)
        self.assertIsNone(report.percentile([], 0.95))
        self.assertEqual(report.percentile([2], 0.95), 2)

    def test_cache(self):
        row = dict(
            seconds=1,
            tokens=11,
            input_tokens=50,
            cached_tokens=10,
            chars=20,
            ttft=0.4,
            strict=True,
            workers=1,
            turns=1,
            finish="stop",
        )
        self.assertEqual(report.metrics([row])["cached_pct"], 20)
        self.assertEqual(report.metrics([row])["chars_s"], 20)
        self.assertIsNone(report.metrics([row, dict(row, cached_tokens=None)])["cached_pct"])
        self.assertIsNone(report.metrics([dict(row, turns=2)])["chars_s"])

    def test_rates(self):
        r = dict(seconds=2, tokens=11, ttft=1, strict=True, workers=1, turns=1, finish="stop")
        m = report.metrics([r, r])
        self.assertEqual((m["decode_s"], m["tokens_s"], m["solved_min"]), (10, 5.5, 30))
        self.assertIsNone(report.metrics([dict(r, workers=2)])["tokens_s"])
        self.assertIsNone(report.metrics([dict(r, turns=2)])["tokens_s"])
