"""Measure sequential greedy generation with a warmed context on Qwen S4."""

import argparse
import hashlib
import os
import re
import statistics
from pathlib import Path

import bench

URL = "http://127.0.0.1:8098/v1"


def prompts():
    speed = bench.read(bench.DATA / "speed.jsonl")
    tasks = bench.read(bench.DATA / "tasks.jsonl")
    for group, task in zip(("prose", "analysis", "code"), speed[:3]):
        yield group, task
    for i in [3, 15, 19, 37, 47]:
        yield "RE", tasks[i]


def digest(item):
    return hashlib.sha256(item.encode("utf-8")).hexdigest()


def measure(task, group, model, rep, url):
    a = bench.ask(url, model, task, "qwen")
    u = a["usage"]
    return dict(
        id=task["id"],
        group=group,
        iteration=rep,
        model=model,
        task=a["hash"],
        finish=a["finish"],
        answer=digest(a["text"]),
        tokens=u["completion_tokens"],
        prompt=u["prompt_tokens"],
        cached=u["prompt_tokens_details"]["cached_tokens"],
        elapsed=a["seconds"],
        first=a["ttft"],
    )


def run(out, cases, repeats, url=URL):
    model = bench.model_id(url, "qwen", None)
    with out.open("x", encoding="ascii") as f:
        for group, task in cases:
            first = measure(task, group, model, -1, url)
            for rep in range(repeats):
                row = measure(task, group, model, rep, url)
                if row["answer"] != first["answer"]:
                    raise ValueError(f"not repeatable on {task['id']}")
                f.write(bench.line(row))
                f.flush()
            print(group, task["id"], row["tokens"], flush=True)


def signature(row):
    return tuple(row[k] for k in ("model", "id", "task", "group", "iteration", "prompt", "cached"))


def validate(rows, cases, repeats):
    expected = [
        (group, task["id"], digest(bench.line(task)), i) for group, task in cases for i in range(repeats)
    ]
    if [(r["group"], r["id"], r["task"], r["iteration"]) for r in rows] != expected:
        raise ValueError("incomplete or incompatible run, use a fresh label")
    seen = {}
    for r in rows:
        if r["cached"] != r["prompt"] or r["tokens"] <= 1 or not 0 < r["first"] < r["elapsed"]:
            raise ValueError("invalid timing or incomplete prompt reuse")
        value = (r["answer"], r["finish"], r["tokens"])
        if seen.setdefault(r["task"], value) != value:
            raise ValueError("non-repeatable output")


def compare(rows, ref):
    if list(map(signature, rows)) != list(map(signature, ref)):
        raise ValueError("different inputs, order, model or cache")
    return [
        i
        for i, (x, y) in enumerate(zip(rows, ref), 1)
        if any(x[k] != y[k] for k in ("tokens", "answer", "finish"))
    ]


def rate(rows):
    return sum(x["tokens"] - 1 for x in rows) / sum(x["elapsed"] - x["first"] for x in rows)


def summary(rows, ref):
    for group in [*dict.fromkeys(x["group"] for x in rows), "all"]:
        a = [x for x in rows if group == "all" or x["group"] == group]
        delta = ""
        if ref:
            b = [x for x in ref if group == "all" or x["group"] == group]
            delta = f"  {100 * (rate(a) / rate(b) - 1):+.2f}%"
        print(
            f"{group:9} n={len(a):2} {rate(a):6.1f} tok/s  median {statistics.median(rate([x]) for x in a):6.1f}  E2E {sum(x['tokens'] for x in a) / sum(x['elapsed'] for x in a):6.1f} tok/s{delta}"
        )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("label")
    p.add_argument("--port", type=int, default=8098, help="local S4 port")
    p.add_argument("--repeats", type=int, default=2)
    p.add_argument("--compare", type=Path)
    p.add_argument("--published", action="store_true")
    args = p.parse_args()
    if not 1 <= args.port <= 65535:
        p.error("invalid port")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", args.label) or not 1 <= args.repeats <= 20:
        p.error("invalid label or repeats")
    os.chdir(Path(__file__).resolve().parent)
    os.environ.pop("RETEST_API_KEY", None)
    cases = list(prompts())
    out = (Path("reports/3090") if args.published else bench.OUT) / (args.label + ".decode.jsonl")
    if not out.exists() and not args.published:
        out.parent.mkdir(exist_ok=True)
        run(out, cases, args.repeats, f"http://127.0.0.1:{args.port}/v1")
    rows = bench.read(out)
    ref = bench.read(args.compare) if args.compare else None
    try:
        validate(rows, cases, args.repeats)
        if ref is not None:
            validate(ref, cases, args.repeats)
            diff = compare(rows, ref)
            if diff:
                p.error(f"changed outputs at {diff}")
    except ValueError as exc:
        p.error(str(exc))
    summary(rows, ref)
    if ref:
        print(f"{len(rows)} exact pairs")


if __name__ == "__main__":
    main()
