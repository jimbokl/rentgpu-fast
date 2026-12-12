"""Crossover measurement of the REngine CLI versus direct local Seppia HTTP."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import bench
import prepare
import report
from bench import OUT, DATA, line, read
from retest import run_grade

ROOT = Path(__file__).resolve().parent
SHELL = ROOT.parent / "REngine"
EXE = SHELL / "target/release" / ("rengine.exe" if sys.platform == "win32" else "rengine")
CLIENTS = ("direct", "rengine")


def sequence(tasks):
    """Both orders for every task. Balance initial positions within each round."""
    for rep in range(2):
        for i, t in enumerate(tasks):
            clients = CLIENTS if (i + rep) % 2 == 0 else CLIENTS[::-1]
            for pos, client in enumerate(clients):
                yield rep + 1, t, client, pos + 1


def invoke(client, url, model, task):
    start = time.perf_counter()
    if client == "direct":
        result = bench.ask(url, model, task, "qwen")
        first = result["text_s"]
    else:
        cmd = [str(EXE), "-p", "qwen", "ask", "--messages", "--stats-json", "--max", str(task["max_tokens"])]
        with subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        ) as p:
            p.stdin.write(line(task["messages"]).encode())
            p.stdin.close()
            p.stdin = None
            initial = p.stdout.read(1)
            first = time.perf_counter() - start
            rest, error = p.communicate(timeout=620)
        if p.returncode:
            raise RuntimeError(error.decode(errors="replace")[:400])
        result = json.loads(error)
        if result["model"] != model:
            raise ValueError("model changed")
        result.update(
            id=task["id"],
            text=(initial + rest).decode(),
            hash=hashlib.sha256(line(task).encode()).hexdigest(),
        )
    result.update(wall=time.perf_counter() - start, wall_first=first, workers=1, thinking=False)
    return result


def label(name, client, rep):
    return f"{name}-{client}-{rep}"


def run(name, tasks, prime=False):
    profile = json.loads((SHELL / "profiles.json").read_bytes())["qwen"]
    url = profile["url"]
    if url != "http://127.0.0.1:8098/v1" or profile["backend"] != "qwen":
        raise ValueError("expected local Qwen S4 profile")
    model = bench.model_id(url, "qwen", None)
    if model != profile["model"] or not EXE.exists():
        raise ValueError("build REngine release and start the matching Qwen profile")
    OUT.mkdir(exist_ok=True)
    names = [label(name, c, r) for c in CLIENTS for r in (1, 2)]
    if any((OUT / (n + ".jsonl")).exists() for n in names):
        raise ValueError("choose a fresh name for an uninterrupted crossover run")
    warm = dict(id="warm", messages=[dict(role="user", content="Return just READY.")], max_tokens=16)
    for client in CLIENTS:
        invoke(client, url, model, warm)
    if prime:
        for task in tasks:
            invoke("direct", url, model, task)
        print("Primed", len(tasks), "prompts before crossover", flush=True)
    for rep, task, client, position in sequence(tasks):
        record = invoke(client, url, model, task)
        record["position"] = position
        path = OUT / (label(name, client, rep) + ".jsonl")
        with path.open("a", encoding="ascii") as f:
            f.write(line(record))
        print(
            rep,
            task["id"],
            client,
            round(record["wall"], 3),
            record["usage"]["completion_tokens"],
            flush=True,
        )
    for item in names:
        run_grade(item, DATA / "quick.jsonl")
        rows = report.merge(item, tasks, Path("fixtures/reference.jsonl"))
        report.export(item, rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--name", required=True)
    parser.add_argument("--summarize", action="store_true")
    parser.add_argument("--prime", action="store_true", help="send every prompt once before timing")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", args.name):
        parser.error("invalid run name")
    os.chdir(ROOT)
    os.environ.pop("RETEST_API_KEY", None)
    os.environ["RENGINE_HOME"] = str(SHELL)
    if not args.summarize:
        prepare.main()
        run(args.name, read(DATA / "quick.jsonl"), args.prime)
    from shell_report import summarize

    summarize(args.name)


if __name__ == "__main__":
    main()
