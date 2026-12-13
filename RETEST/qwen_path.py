"""Time the Qwen S4 paths separately on an idle local server, without external traffic."""

import argparse
import copy
import hashlib
import os
import re
import statistics
from pathlib import Path

import bench

URL = "http://127.0.0.1:8098/v1"


def cases(source, tag):
    items = copy.deepcopy(source[:12])
    for i, t in enumerate(items):
        t["messages"][0]["content"] = f"Batch {tag}, case {i}.\n" + t["messages"][0]["content"]
        t["max_tokens"] = 48
    for i, t in enumerate(items):
        yield "new", i, t
    for rep in range(3):
        for i, t in enumerate(items):
            yield "rotate", i, t
    for i in [3, 0, 4, 1]:
        t = dict(items[i], max_tokens=384)
        yield "restore", i, t
        for _ in range(3):
            yield "decode", i, t
    for i, t in enumerate(items):
        longer = copy.deepcopy(t)
        longer["messages"].extend(
            [
                {"role": "assistant", "content": "I will return the function."},
                {"role": "user", "content": "Use C and omit the explanation."},
            ]
        )
        yield "extend", i, longer


def summary(rows):
    wall = sum(r["seconds"] for r in rows)
    tokens = sum(r["tokens"] for r in rows)
    print(f"Total {len(rows)} requests, {wall:.3f} s, {tokens} tokens, E2E {tokens / wall:.1f} tok/s")
    for group in dict.fromkeys(r["group"] for r in rows):
        a = [r for r in rows if r["group"] == group]
        total = sum(r["seconds"] for r in a)
        tokens = sum(r["tokens"] for r in a)
        tt = sorted(r["first"] for r in a)
        rate = (tokens - len(a)) / (total - sum(tt))
        cache = 100 * sum(r["cached"] for r in a) / sum(r["prompt"] for r in a)
        print(
            f"{group:10} {len(a):2} requests, {total:6.2f} s, TTFT p50 {1000 * statistics.median(tt):7.2f} ms, "
            f"decode {rate:6.1f} tok/s, E2E {tokens / total:6.1f} tok/s, cached {cache:.1f}%"
        )


def check_large(tag, url=URL):
    model = bench.model_id(url, "qwen", None)
    tests = [t for t in bench.read(bench.DATA / "context.jsonl") if t["id"].startswith("lookup-512-")]
    if len(tests) != 2:
        raise SystemExit("prepare context data first")
    for t in tests:
        t["messages"][0]["content"] = f"Batch {tag}.\n" + t["messages"][0]["content"]
    previous = {}
    for t in tests * 2:
        result = bench.ask(url, model, t, "qwen")
        usage = result["usage"]
        cached = usage["prompt_tokens_details"]["cached_tokens"]
        size = usage["prompt_tokens"]
        key = t["id"]
        code = re.search(r"KEEP-\d+-OK", t["messages"][0]["content"]).group()
        print(key, size, "tokens, cached", cached, flush=True)
        if size < 8192 or cached != (size if key in previous else 0):
            raise SystemExit("unexpected reuse for large snapshot, try a fresh tag")
        if code not in result["text"] or result["text"] != previous.setdefault(key, result["text"]):
            raise SystemExit("large snapshot content changed")


def validate(rows, tasks, tag):
    expected = [(g, i, hashlib.sha256(bench.line(t).encode()).hexdigest()) for g, i, t in cases(tasks, tag)]
    if [(r["group"], r["case"], r["task"]) for r in rows] != expected:
        raise ValueError("incomplete or incompatible run, use a fresh label")
    for r in rows:
        group, cached, size = r["group"], r["cached"], r["prompt"]
        if (
            (group == "new" and cached != 0)
            or (group == "extend" and not 0 < cached < size)
            or (group in {"rotate", "decode", "restore"} and cached != size)
        ):
            raise ValueError(f"unexpected reuse in {group}, use a new label and fresh tag")


def changed_outputs(rows, ref):
    if len(rows) != len(ref) or any(
        any(r[k] != a[k] for k in ("model", "group", "case", "task", "prompt", "cached"))
        for r, a in zip(rows, ref)
    ):
        raise ValueError("input, model or cache mismatch")
    diff = [
        i
        for i, (r, a) in enumerate(zip(rows, ref), 1)
        if any(r[k] != a[k] for k in ("tokens", "answer", "finish"))
    ]
    return diff


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("label")
    p.add_argument("--tag", default="kvc01")
    p.add_argument("--port", type=int, default=8098, help="local S4 port")
    p.add_argument("--compare", type=Path)
    p.add_argument(
        "--published", action="store_true", help="read from reports/3090 without calling the server"
    )
    p.add_argument(
        "--large",
        action="store_true",
        help="also alternate two 14.9k prompts after timing",
    )
    opt = p.parse_args()
    if not 1 <= opt.port <= 65535:
        p.error("invalid port")
    url = f"http://127.0.0.1:{opt.port}/v1"
    if not all(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", x) for x in (opt.label, opt.tag)):
        p.error("invalid label or tag")
    os.chdir(Path(__file__).resolve().parent)
    os.environ.pop("RETEST_API_KEY", None)
    tasks = bench.read(bench.DATA / "quick.jsonl")
    if len(tasks) != 30:
        p.error("run prepare.py first")
    out = bench.OUT / (opt.label + ".path.jsonl")
    if opt.published:
        out = Path("reports/3090") / out.name
        if not out.is_file() or opt.large:
            p.error("published run missing or online --large requested")
    else:
        bench.OUT.mkdir(exist_ok=True)
    if not out.exists():
        model = bench.model_id(url, "qwen", None)
        rows = []
        warm = dict(
            id="warm",
            messages=[dict(role="user", content="Count to 60 in words.")],
            max_tokens=80,
        )
        for _ in range(2):
            bench.ask(url, model, warm, "qwen")
        with out.open("x", encoding="ascii") as f:
            for group, idx, t in cases(tasks, opt.tag):
                a = bench.ask(url, model, t, "qwen")
                u = a["usage"]
                row = dict(
                    group=group,
                    case=idx,
                    prompt=u["prompt_tokens"],
                    cached=u["prompt_tokens_details"]["cached_tokens"],
                    tokens=u["completion_tokens"],
                    seconds=a["seconds"],
                    first=a["ttft"],
                    task=a["hash"],
                    answer=hashlib.sha256(a["text"].encode()).hexdigest(),
                    finish=a["finish"],
                    model=model,
                )
                f.write(bench.line(row))
                f.flush()
                rows.append(row)
                if len(rows) % 12 == 0:
                    print(len(rows), group, flush=True)
    rows = bench.read(out)
    try:
        validate(rows, tasks, opt.tag)
        summary(rows)
        if opt.compare:
            ref = bench.read(opt.compare)
            diff = changed_outputs(rows, ref)
            print("Changed outputs", len(diff), diff)
            if diff:
                raise SystemExit(1)
            elapsed = sum(r["seconds"] for r in rows)
            before = sum(r["seconds"] for r in ref)
            print(f"Total time change {100 * (elapsed / before - 1):+.2f}%")
    except ValueError as exc:
        p.error(str(exc))
    if opt.large:
        check_large(opt.tag, url)


if __name__ == "__main__":
    main()
