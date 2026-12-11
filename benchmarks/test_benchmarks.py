import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from run import MODEL, exact, load_replays, tool_expectation
from same_host import benchmark_profiles, input_fingerprint, measure_stage, process_group, report, wait_ready


ROOT = Path(__file__).resolve().parent
FENCE = chr(96) * 3
EDIT_TOOL = {"type": "function", "function": {"name": "edit", "parameters": {"type": "object"}}}


@contextlib.contextmanager
def fixture(engine, bad_quality=False, context=204800, drafter="dflash2", fenced_edit=False):
    class Fixture(BaseHTTPRequestHandler):
        last = None
        requests = []

        def log_message(self, *_):
            pass

        def send(self, payload, mime="application/json"):
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.end_headers()
            self.wfile.write(payload.encode())

        def do_GET(self):
            if self.path == "/health":
                value = {"loaded": True, "model": MODEL, "max_context": context}
            elif self.path == "/metrics" and engine == "strata":
                value = {"requests": [self.last] if self.last else []}
            elif self.path == "/v1/stats" and engine == "seppia":
                value = {"last_request": self.last, "kv": {"max_tokens": 204800}, "drafter": {"kind": drafter}}
            else:
                self.send_error(404)
                return
            self.send(json.dumps(value))

        def do_POST(self):
            assert self.path == "/v1/chat/completions"
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.requests.append(body)
            prompt = body["messages"][0]["content"]
            tokens = body["max_tokens"]
            total = 30
            finish = "stop"
            if "WARMUP" in prompt:
                chunks = [{"content": "WARMUP-203"}]
            elif FENCE + "python\n" in prompt:
                code = prompt.split(FENCE + "python\n")[1].removesuffix(FENCE).replace("row_037 = 108047", "row_037 = 712345")
                if bad_quality:
                    code = code.replace("# inventory count 037", "# altered comment")
                if fenced_edit:
                    code = f"{FENCE}python\n{code}{FENCE}"
                chunks = [{"content": code}]
            elif "Call the read tool" in prompt:
                chunks = [{"tool_calls": [{"index": 0, "function": {"name": "read", "arguments": '{"path"'}}]},
                          {"tool_calls": [{"index": 0, "function": {"arguments": ':"fixture.txt"}'}}]}]
                finish = "tool_calls"
            elif "exact value only" in prompt:
                chunks = [{"reasoning_content": "Fixture reasoning"}] if bad_quality else [{"content": "BB-CHECK-4821"}]
            elif "Return keeper codes 1, 2 and 3" in prompt:
                chunks = [{"content": "KALIN-437-BRAVO,NORD-892-DELTA,RIVER-516-OMEGA"}]
                total = 1000512
            elif "Keeper code" in prompt:
                chunks = [{"content": "KALIN-437-BRAVO"}]
                total = 195305
            elif "private fixture" in prompt:
                chunks = [{"content": "expected replay answer"}]
            elif "private edit" in prompt:
                target = '"private-file.txt"' if engine == "strata" else '"other-file.txt"'
                chunks = [{"tool_calls": [{"index": 0, "function": {"name": "edit", "arguments": '{"path":'}}]},
                          {"tool_calls": [{"index": 0, "function": {"arguments": target + '}'}}]}]
                finish = "tool_calls"
            else:
                chunks = [{"content": "Synthetic long output."}]
                finish = "length"
            ms = (1000 if engine == "strata" else 600) + len(self.requests)
            if engine == "strata":
                type(self).last = {"engine_generated": tokens, "decode_ms": ms, "prompt_ms": 100,
                                   "first_engine_token_s": 0.1, "prompt_total": total, "reused": 0}
            else:
                type(self).last = {"generated_tokens": tokens, "decode_s": ms / 1000, "prefill_s": 0.1,
                                   "ttft_s": 0.1, "prompt_tokens": total, "reused_tokens": 0,
                                   "spec_accepted_tokens": 10, "spec_rounds": 5}
            events = [{"choices": [{"delta": part, "finish_reason": None}]} for part in chunks]
            events.append({"choices": [{"delta": {}, "finish_reason": finish}],
                           "usage": {"prompt_tokens": total, "completion_tokens": tokens}})
            sse = "".join(f"data: {json.dumps(event)}\r\n\r\n" for event in events) + "data: [DONE]\r\n\r\n"
            self.send(sse, "text/event-stream")

    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        serving = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        serving.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", Fixture.requests
        finally:
            server.shutdown()
            serving.join()


class BenchmarksTest(unittest.TestCase):
    def cli(self, name, *args):
        return subprocess.run([sys.executable, ROOT / name, *args], text=True, capture_output=True, timeout=10)

    def test_exact_check_describes_formatting_and_partial_output_without_accepting_them(self):
        _, check = exact("    return value")
        output = {"finish_reason": "stop", "tool_calls": []}
        for text, failure in (("    return value\n", None), ("return value", "surrounding-whitespace"),
                              (f"{FENCE}python\n    return value\n{FENCE}", "markdown-fence"),
                              ("    return val", "partial-text"), ("    return value!", "extra-text")):
            with self.subTest(failure=failure):
                self.assertEqual(check({**output, "text": text}), failure)

    def test_seppia_reports_the_required_drafter_before_requests(self):
        with tempfile.TemporaryDirectory() as output, fixture("seppia", drafter="none") as (base, requests):
            log = Path(output) / "benchmark.jsonl"
            result = self.cli("run.py", "seppia-off", base, log, "--expect-drafter", "dflash2")
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("expected drafter (dflash2)", result.stderr)
            self.assertEqual(requests, [])
            result = self.cli("run.py", "seppia-off", base, Path(output) / "correct.jsonl", "--expect-drafter", "none")
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_paired_agent_replay_requires_the_expected_edit_arguments(self):
        with tempfile.TemporaryDirectory() as output:
            path = Path(output)
            text = path / "text.json"
            text.write_text(json.dumps([{"messages": [{"role": "user", "content": "private fixture"}],
                                         "max_tokens": 32, "expected_text": "expected replay answer"}]))
            edit = path / "edit.json"
            edit.write_text(json.dumps([{"messages": [{"role": "user", "content": "private edit"}], "max_tokens": 64,
                                         "tools": [EDIT_TOOL], "expected_tool_call": {"name": "edit", "arguments": {"path": "private-file.txt"}}}]))
            baseline, candidate = path / "baseline.jsonl", path / "candidate.jsonl"
            settings = ("--rounds", "1", "--replay", text, "--replay", edit)
            with fixture("strata") as (base, a), fixture("seppia", fenced_edit=True) as (variant, b):
                result = self.cli("run.py", "strata", base, baseline, *settings)
                self.assertEqual(result.returncode, 0, result.stderr)
                result = self.cli("run.py", "seppia", variant, candidate, *settings)
                self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(a, b)
            self.assertEqual(a[-2]["messages"][0]["content"], "private fixture")
            self.assertEqual(a[-1]["tools"], [EDIT_TOOL])
            self.assertEqual(a[-1]["tool_choice"], "auto")
            self.assertNotIn("expected_tool_call", a[-1])
            old = [row for row in map(json.loads, baseline.read_text().splitlines()) if row["kind"] == "replay"]
            self.assertTrue(old[-1]["correct"])
            report = self.cli("compare.py", baseline, candidate, "--min-speedup", "2")
            self.assertEqual(report.returncode, 1, report.stderr)
            self.assertIn("| replay #2 (инструмент) | OK | Ошибка |", report.stdout)
            self.assertIn("different-tool-arguments", report.stdout)
            self.assertIn("Точное содержимое внутри Markdown-ограждения: edit-cold · seppia, edit-warm · seppia", report.stdout)
            self.assertIn("Запросы с точным ответом у обеих сборок (1 из 2)", report.stdout)
            self.assertIn("Цель 2× по рабочим запросам не подтверждена", report.stdout)
            for value in ("private edit", "private-file.txt", "other-file.txt"):
                self.assertNotIn(value, candidate.read_text())

    def test_exact_tool_args_reject_duplicate_keys_and_invalid_json(self):
        _, check = tool_expectation({"name": "edit", "arguments": {"path": "fixture.txt", "count": 1}})
        for args, failure in ((r'{"count":1,"path":"fixture.txt"}', None),
                              (r'{"path":"wrong.txt","path":"fixture.txt","count":1}', "invalid-tool-json"),
                              (r'{"path":"fixture.txt","count":NaN}', "invalid-tool-json"),
                              (r'{"path":"fixture.txt","count":true}', "different-tool-arguments")):
            with self.subTest(failure=failure):
                self.assertEqual(check({"finish_reason": "tool_calls", "tool_calls": [{"name": "edit", "arguments": args}]}), failure)

    def test_published_agent_cases_include_confirmation_and_failure(self):
        cases = load_replays(ROOT / "coding-tool-replay.json", 204800)
        self.assertEqual(cases[0]["expected_tool_call"]["name"], "edit")
        self.assertEqual([case["expected_text"] for case in cases[1:]], ["EDITED", "RETRY"])
        for case in cases[1:]:
            request, result = case["messages"][-2:]
            self.assertEqual(request["tool_calls"][0]["id"], result["tool_call_id"])

    def test_strata_million_context_runs_a_three_position_check(self):
        with tempfile.TemporaryDirectory() as output, fixture("strata", context=1048576) as (base, requests):
            log = Path(output) / "strata-1m.jsonl"
            result = self.cli("run.py", "strata", base, log, "--context", "1048576", "--rounds", "1", "--deep")
            self.assertEqual(result.returncode, 0, result.stderr)
            rows = [json.loads(line) for line in log.read_text().splitlines()]
            recall = next(row for row in rows if row["kind"] == "recall-1m")
            self.assertEqual(recall["prompt_tokens"], 1000512)
            self.assertTrue(recall["correct"])
            lines = requests[-1]["messages"][0]["content"].splitlines()
            self.assertEqual(len(lines), 34501)
            for i, index in enumerate((16, 17250, 34484), 1):
                self.assertIn(f"Keeper code {i}", lines[index])

    def test_comparison_replays_identical_inputs_and_reports_comment_regression(self):
        with tempfile.TemporaryDirectory() as output:
            path = Path(output)
            baseline, candidate = path / "baseline.jsonl", path / "candidate.jsonl"
            replay = path / "private.json"
            replay.write_text(json.dumps([{"messages": [{"role": "user", "content": "private fixture"}],
                                          "max_tokens": 32, "expected_text": "expected replay answer"}]))
            with fixture("strata") as (base, a), fixture("seppia", bad_quality=True) as (variant, b):
                settings = ("--rounds", "1", "--deep", "--replay", replay)
                result = self.cli("run.py", "strata", base, baseline, *settings)
                self.assertEqual(result.returncode, 0, result.stderr)
                result = self.cli("run.py", "seppia", variant, candidate, *settings)
                self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(a, b)
            log = candidate.read_text(encoding="utf-8")
            self.assertNotIn("private fixture", log)
            self.assertNotIn("expected replay answer", log)
            self.assertNotIn("Fixture reasoning", log)
            rows = {row["kind"]: row for row in map(json.loads, log.splitlines())}
            self.assertEqual(rows["edit-cold"]["quality_failure"], "different-text")
            self.assertEqual(rows["edit-cold"]["requested_output_tokens"], 3600)
            self.assertEqual(rows["tool-result"]["quality_failure"], "empty-text")
            self.assertEqual(rows["tool-result"]["reasoning_chars"], len("Fixture reasoning"))
            self.assertEqual(rows["tool-result"]["text_chars"], 0)
            report = self.cli("compare.py", baseline, candidate)
            self.assertEqual(report.returncode, 1, report.stderr)
            self.assertIn("Кандидат не прошёл проверки: edit-cold, edit-warm, tool-result", report.stdout)
            self.assertIn("| tool-call | OK | OK |", report.stdout)
            self.assertIn("| recall-196k | OK | OK |", report.stdout)
            self.assertIn("| tool-result | seppia | empty-text | stop | 128 / 128 | 0 / 17 |", report.stdout)

            changed = [json.loads(line) for line in log.splitlines()]
            changed[0]["plan"][-1]["check"] = "different expectation"
            changed[-2]["check"] = "different expectation"
            candidate.write_text("".join(json.dumps(row) + "\n" for row in changed))
            report = self.cli("compare.py", baseline, candidate)
            self.assertEqual(report.returncode, 2)
            self.assertIn("Разные окна, входы, порядок или критерии качества", report.stderr)
            candidate.write_text(log.rsplit("\n", 2)[0] + "\n")
            report = self.cli("compare.py", baseline, candidate)
            self.assertEqual(report.returncode, 2)
            self.assertIn("прогон не завершён", report.stderr)

            faster = [json.loads(line) for line in baseline.read_text(encoding="utf-8").splitlines()]
            for entry in faster:
                if "wall_s" in entry:
                    entry["wall_s"] /= 2
            candidate.write_text("".join(json.dumps(row) + "\n" for row in faster))
            report = self.cli("compare.py", baseline, candidate, "--min-speedup", "2")
            self.assertEqual(report.returncode, 0, report.stderr)
            self.assertRegex(report.stdout, r"Рабочие запросы \(1\), полное время: .*2\.00×\.")
            report = self.cli("compare.py", baseline, candidate, "--min-speedup", "2.1")
            self.assertEqual(report.returncode, 1)
            self.assertIn("Замер ниже заданной цели 2.1×.", report.stdout)

            work = next(entry for entry in faster if entry["kind"] == "replay")
            work["wall_s"] *= 2
            candidate.write_text("".join(json.dumps(row) + "\n" for row in faster))
            report = self.cli("compare.py", baseline, candidate, "--min-speedup", "2")
            self.assertEqual(report.returncode, 1, report.stderr)
            self.assertIn("для коротких запросов: 2.00×", report.stdout)
            self.assertRegex(report.stdout, r"Рабочие запросы \(1\), полное время: .*1\.00×\.")

            baseline_rows = [json.loads(line) for line in baseline.read_text(encoding="utf-8").splitlines()]
            next(entry for entry in baseline_rows if entry["kind"] == "replay")["correct"] = False
            baseline.write_text("".join(json.dumps(row) + "\n" for row in baseline_rows))
            report = self.cli("compare.py", baseline, candidate, "--min-speedup", "2")
            self.assertEqual(report.returncode, 1, report.stderr)
            self.assertIn("Цель 2× по рабочим запросам не подтверждена", report.stdout)


class SameHostTests(unittest.TestCase):
    def test_multiple_replay_files_are_fingerprinted_in_order(self):
        with tempfile.TemporaryDirectory() as output:
            first = Path(output) / "first.json"
            second = Path(output) / "second.json"
            first.write_text("first")
            second.write_text("second")
            def fingerprint(*files):
                return input_fingerprint(SimpleNamespace(replay=files, drafting="dflash2"), {})["replay_sha256"]
            self.assertEqual(fingerprint(first, second), [fingerprint(first), fingerprint(second)])
            self.assertNotEqual(fingerprint(first, second), fingerprint(second, first))

    def test_report_compares_each_variant_to_strata_and_isolates_drafting(self):
        with patch("same_host.load_benchmark", side_effect=lambda path: path), patch("same_host.compare") as compare:
            compare.side_effect = [True, False, True]
            self.assertEqual(report(["strata", "seppia", "seppia-off"], 2), 0)
            self.assertEqual([call.args for call in compare.call_args_list],
                             [("strata", "seppia", 2), ("strata", "seppia-off", 2), ("seppia", "seppia-off")])
            self.assertEqual(compare.call_args.kwargs, {"target": None})

    def test_compare_drafting_uses_the_same_engines_but_separates_variant_attempts(self):
        profiles = []

        def run(workspace, profile, source, port, extras, args, manifest, attempt):
            profiles.append((attempt["name"], profile, source, port, tuple(extras), attempt["drafting"]))
            (workspace / f"{attempt['name']}.jsonl").write_text("mock result\n")

        args = SimpleNamespace(resume=False)
        inputs = {"schema": 1, "drafting": "compare"}
        with tempfile.TemporaryDirectory() as output, patch("same_host.run_profile", side_effect=run), patch("same_host.wait_gpu_idle"):
            results = benchmark_profiles(Path(output), args, inputs)
            self.assertEqual([path.stem for path in results], ["strata", "seppia", "seppia-off"])
        self.assertEqual([(label, profile, drafting) for label, profile, *_, drafting in profiles],
                         [("strata", "strata", "dflash2"), ("seppia", "seppia", "dflash2"), ("seppia-off", "seppia", "off")])
        self.assertEqual(profiles[1][1:3], profiles[2][1:3])
        self.assertEqual(profiles[1][4], profiles[2][4])
        self.assertNotEqual(profiles[1][3], profiles[2][3])

    def test_readiness_detects_a_background_model_exit(self):
        with tempfile.TemporaryDirectory() as output, patch("same_host.get") as health:
            engine = Path(output)
            (engine / "serve.failed").write_text("mock engine crashed\n")
            live_wrapper = SimpleNamespace(poll=lambda: None)
            with self.assertRaisesRegex(RuntimeError, "exited before readiness"):
                wait_ready(live_wrapper, "http://127.0.0.1:8098", engine)
            health.assert_not_called()

    def test_failed_comparison_resumes_on_the_same_inputs_and_reuses_intact_results(self):
        inputs = {"schema": 1, "uuid": "GPU-fixture", "drafting": "off", "replay_sha256": "fixture"}
        attempts = []

        def run(workspace, profile, _source, _port, _extras, _args, manifest, attempt):
            name = attempt["name"]
            attempts.append(name)
            with measure_stage(workspace, manifest, attempt, "prepare"):
                if name == "seppia":
                    raise RuntimeError("initial preparation failed")
            with measure_stage(workspace, manifest, attempt, "benchmark"):
                (workspace / f"{name}.jsonl").write_text(f"fixture result for {profile}\n")

        with tempfile.TemporaryDirectory() as output, patch("same_host.run_profile", side_effect=run), patch("same_host.wait_gpu_idle"):
            workspace = Path(output)
            with self.assertRaisesRegex(RuntimeError, "initial preparation failed"):
                benchmark_profiles(workspace, SimpleNamespace(resume=False), inputs)
            manifest = json.loads((workspace / "host.json").read_text())
            self.assertEqual(manifest["profiles"]["strata"][0]["status"], "complete")
            failed = manifest["profiles"]["seppia"][0]
            self.assertEqual((failed["status"], failed["stage"], failed["error"]), ("failed", "prepare", "RuntimeError"))
            self.assertIn("prepare", failed["seconds"])

            resume = SimpleNamespace(resume=True)
            with self.assertRaisesRegex(ValueError, "Resume requires the same GPU"):
                benchmark_profiles(workspace, resume, {**inputs, "uuid": "other-GPU"})
            self.assertEqual(attempts, ["strata", "seppia"])

            first, second = benchmark_profiles(workspace, resume, inputs)
            self.assertEqual((first.name, second.name), ("strata.jsonl", "seppia-2.jsonl"))
            self.assertEqual(attempts, ["strata", "seppia", "seppia-2"])

            first.write_text("changed since the run\n")
            first, second = benchmark_profiles(workspace, resume, inputs)
            self.assertEqual((first.name, second.name), ("strata-2.jsonl", "seppia-2.jsonl"))
            self.assertEqual(attempts, ["strata", "seppia", "seppia-2", "strata-2"])

    def test_teardown_retries_darwin_probe_while_the_process_exits(self):
        killpg = os.killpg
        first_probe_failed = False

        def signal_group(pid, signum):
            nonlocal first_probe_failed
            if signum == 0 and not first_probe_failed:
                first_probe_failed = True
                raise PermissionError("Darwin exited-group race")
            return killpg(pid, signum)

        with patch("same_host.sys.platform", "darwin"), patch("same_host.os.killpg", side_effect=signal_group):
            with process_group([sys.executable, "-c", "import time; time.sleep(30)"], ROOT) as model:
                self.assertIsNone(model.poll())
        self.assertTrue(first_probe_failed)
        self.assertIsNotNone(model.returncode)

    def test_teardown_releases_the_previous_models_socket(self):
        body = (
            "import socket, time\n"
            "sock = socket.socket()\n"
            "sock.bind(('127.0.0.1', 0))\n"
            "sock.listen()\n"
            "print(sock.getsockname()[1], flush=True)\n"
            "time.sleep(30)\n"
        )
        with process_group([sys.executable, "-c", body], ROOT, subprocess.PIPE) as model:
            with model.stdout:
                port = int(model.stdout.readline())
            with socket.create_connection(("127.0.0.1", port), timeout=1) as peer:
                self.assertEqual(peer.getpeername()[1], port)
        with self.assertRaises(OSError):
            socket.create_connection(("127.0.0.1", port), timeout=1)


if __name__ == "__main__":
    unittest.main()
