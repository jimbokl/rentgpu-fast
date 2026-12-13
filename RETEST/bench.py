"""Local paired decompiler benchmark. Python 3.10+, requests. Run from this directory."""

import argparse
import hashlib
import json
import os
import platform
import random
import re
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

import requests

DATA, OUT = Path("data"), Path("results")
SEED = 20261212


def read(p):
    return [json.loads(x) for x in p.read_bytes().splitlines() if x.strip()] if p.exists() else []


def line(x):
    return json.dumps(x, ensure_ascii=True, separators=(",", ":")) + "\n"


def read_log(path):
    """Recover a torn final write only. Never skip damaged completed rows."""
    data = path.read_bytes() if path.exists() else b""
    if data and not data.endswith(b"\n"):
        start = data.rfind(b"\n") + 1
        try:
            json.loads(data[start:])
        except (json.JSONDecodeError, UnicodeDecodeError):
            for record in data[:start].splitlines():
                json.loads(record)
            path.with_suffix(".partial").write_bytes(data[start:])
            with path.open("r+b") as f:
                f.truncate(start)
        else:
            with path.open("ab") as f:
                f.write(b"\n")
    return read(path)


def make():
    from tools.official.train.prompts import build_cleanup_messages

    tasks = []
    for group, n in [("zerocontam", 118), ("humaneval_track_b", 164), ("mbpp", 100)]:
        rows = read(DATA / ("eval_" + group + ".jsonl"))
        if group == "humaneval_track_b":
            opts = [0, 1, 2, 3] * 41
            random.Random(SEED).shuffle(opts)
            assert all(len(set(r["ref_code"] for r in rows[i : i + 4])) == 1 for i in range(0, len(rows), 4))
            rows = [rows[4 * i + k] for i, k in enumerate(opts)]
        if group == "mbpp":
            ids = sorted(set(r["base_id"] for r in rows))
            random.Random(SEED).shuffle(ids)
            rows = [r for r in rows if r["opt"] == ("O0" if r["base_id"] in ids[:50] else "O2")]
        assert len(rows) == n
        for r in rows:
            msgs = build_cleanup_messages(
                r["ghidra_pseudo"],
                extra_deps=r["extra_deps"],
                rodata=r.get("rodata"),
                param_regs=r.get("param_regs"),
                asm_snippet=r.get("asm"),
                arch=r.get("arch"),
                target_func_name="func0",
            )
            tasks.append(
                dict(
                    id=r["task_id"],
                    suite=group,
                    cluster=hashlib.sha256(r["ref_code"].encode()).hexdigest()[:16],
                    opt=r["opt"],
                    messages=msgs,
                    max_tokens=1536,
                )
            )
    random.Random(SEED).shuffle(tasks)
    for k, item in enumerate(json.loads((DATA / "coding-replay.json").read_bytes())):
        tasks.append(
            dict(
                id="edit" + str(k + 1),
                suite="rentgpu",
                cluster="edit" + str(k + 1),
                opt="",
                messages=item["messages"],
                max_tokens=item["max_tokens"],
            )
        )
    assert len(set(t["id"] for t in tasks)) == len(tasks)
    (DATA / "tasks.jsonl").write_bytes("".join(map(line, tasks)).encode())


def ask(url, model, t, backend, thinking=False):
    kw = {"enable_thinking": thinking}
    if backend == "rosetta":
        kw.update(reasoning_effort=0.95 if thinking else 0.0)
    body = dict(
        model=model,
        messages=t["messages"],
        temperature=0,
        stream=True,
        stream_options={"include_usage": True},
        max_tokens=t["max_tokens"],
        chat_template_kwargs=kw,
    )
    if backend == "generic":
        body.pop("chat_template_kwargs")
    if backend == "qwen" and thinking:
        body.update(enable_thinking=True, reasoning_effort="high", thinking_budget_tokens=2560)
    if "thinking_budget_tokens" in t:
        if not thinking or backend == "generic":
            raise ValueError("thinking budget requires a supported reasoning profile")
        body.update(enable_thinking=True, thinking_budget_tokens=t["thinking_budget_tokens"])
    start = time.perf_counter()
    first = first_text = finish = usage = timings = None
    answer = ""
    done = False
    with requests.post(
        url + "/chat/completions", json=body, headers=auth(), stream=True, timeout=300, allow_redirects=False
    ) as r:
        if not r.ok:
            raise RuntimeError(str(r.status_code) + " " + r.text[:400])
        for raw in r.iter_lines(chunk_size=512):
            if not raw.startswith(b"data:"):
                continue
            if raw[5:].strip() == b"[DONE]":
                done = True
                break
            x = json.loads(raw[5:])
            if "error" in x:
                raise RuntimeError(str(x["error"])[:500])
            if x.get("usage"):
                usage = x["usage"]
            if x.get("timings"):
                timings = x["timings"]
            if not x.get("choices"):
                continue
            c = x["choices"][0]
            delta = c.get("delta", {})
            s = delta.get("content") or ""
            if s or delta.get("reasoning_content") or delta.get("reasoning"):
                if first is None:
                    first = time.perf_counter() - start
            if s and first_text is None:
                first_text = time.perf_counter() - start
            answer += s
            if c.get("finish_reason"):
                finish = c["finish_reason"]
    dur = time.perf_counter() - start
    if not done or not usage or not finish or "completion_tokens" not in usage:
        raise RuntimeError("incomplete SSE stream " + str((usage, finish)))
    return dict(
        id=t["id"],
        model=model,
        hash=hashlib.sha256(line(t).encode()).hexdigest(),
        text=answer,
        seconds=dur,
        ttft=first,
        text_s=first_text,
        finish=finish,
        usage=usage,
        timings=timings,
    )


def auth():
    token = os.environ.get("RETEST_API_KEY")
    return {"Authorization": "Bearer " + token} if token else {}


def model_id(url, backend, requested):
    if requested:
        return requested
    r = requests.get(url + "/models", headers=auth(), timeout=15, allow_redirects=False)
    r.raise_for_status()
    names = [m["id"] for m in r.json()["data"]]
    if len(names) != 1 or (backend != "generic" and backend not in names[0].lower()):
        raise ValueError(f"Choose a model explicitly with --model. Found {names}")
    return names[0]


def snapshot():
    try:
        return subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,driver_version,memory.used,memory.total,temperature.gpu",
                "--format=csv,noheader",
            ],
            timeout=5,
            text=True,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return None


def run(tasks, name, backend, url, model, thinking=False, workers=1):
    if not re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9_.-]*", name):
        raise ValueError("invalid run name")
    if not tasks or len({t["id"] for t in tasks}) != len(tasks):
        raise ValueError("missing or duplicate tasks")
    if not 1 <= workers <= 32:
        raise ValueError("invalid concurrency")
    if backend == "generic" and thinking:
        raise ValueError("configure reasoning at your generic server")
    OUT.mkdir(exist_ok=True)
    dest = OUT / (name + ".jsonl")
    meta = OUT / (name + ".meta.json")
    config = dict(
        backend=backend,
        model=model,
        thinking=thinking,
        workers=workers,
        tasks_sha256=hashlib.sha256("".join(map(line, tasks)).encode()).hexdigest(),
    )
    if meta.exists():
        if json.loads(meta.read_bytes())["config"] != config:
            raise ValueError("use a new run name for a new configuration")
    else:
        meta.write_text(
            line(
                dict(
                    config=config,
                    platform=platform.platform(),
                    gpu=snapshot(),
                    start_utc=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                )
            )
        )
    records = read_log(dest)
    prev = {r["id"]: r for r in records}
    expected = {t["id"]: hashlib.sha256(line(t).encode()).hexdigest() for t in tasks}
    if len(records) != len(prev):
        raise ValueError("duplicate results")
    for k, r in prev.items():
        if (
            r["hash"] != expected.get(k)
            or r["model"] != model
            or r["thinking"] != thinking
            or r["workers"] != workers
        ):
            raise ValueError("incompatible previous result " + k)
    pending = [t for t in tasks if t["id"] not in prev]
    print("run", name, "model", model, "pending", len(pending), "of", len(tasks), flush=True)
    begin = time.perf_counter()

    def one(t):
        result = ask(url, model, t, backend, thinking)
        result.update(workers=workers, thinking=thinking)
        return result

    with dest.open("a", encoding="ascii") as f, ThreadPoolExecutor(workers) as pool:
        # Keep the queue bounded. Partial successful responses survive an API outage.
        for start in range(0, len(pending), workers):
            for i, r in enumerate(pool.map(one, pending[start : start + workers]), 1):
                f.write(line(r))
                f.flush()
                print(
                    len(prev) + start + i,
                    r["id"],
                    r["finish"],
                    r["usage"]["completion_tokens"],
                    len(r["text"]),
                    round(r["seconds"], 3),
                    round(time.perf_counter() - begin, 1),
                    flush=True,
                )
    if pending and not records:
        run_info = json.loads(meta.read_bytes())
        run_info.update(wall_seconds=time.perf_counter() - begin, end_gpu=snapshot())
        meta.write_text(line(run_info))
    return dest


def connection(args):
    default = {"qwen": "http://127.0.0.1:8098/v1", "rosetta": "http://127.0.0.1:8199/v1"}
    url = (args.url or default.get(args.backend, "")).rstrip("/")
    parsed = urlsplit(url)
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("supply the API base with --url http://127.0.0.1:8080/v1")
    return url, model_id(url, args.backend, args.model)


def arguments(p):
    p.add_argument("backend", choices=["qwen", "rosetta", "generic"])
    p.add_argument("--url", help="OpenAI compatible base URL, including /v1")
    p.add_argument("--model")
    p.add_argument("--name", help="unique label for this configuration")
    p.add_argument("--workers", type=int, default=1)


def main():
    p = argparse.ArgumentParser()
    arguments(p)
    p.add_argument(
        "--suite",
        default="quick",
        choices=[
            "smoke",
            "quick",
            "holdout",
            "full",
            "zero",
            "local",
            "purpose",
            "replay",
            "think",
            "think65",
            "speed",
            "context",
        ],
    )
    args = p.parse_args()
    url, model = connection(args)
    suite = args.suite
    name = args.name or args.backend + ("" if suite == "full" else "-" + suite)
    filename = "tasks" if suite == "full" else suite
    tasks = read(DATA / (filename + ".jsonl"))
    run(tasks, name, args.backend, url, model, suite in ("think", "think65"), args.workers)


if __name__ == "__main__":
    main()
