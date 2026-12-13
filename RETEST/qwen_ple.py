"""Reproduce the two pooled arms of a four-run Qwen A B B A trial, offline."""

import argparse
from pathlib import Path
import statistics

import bench
import qwen_path
import report


def load(files, tag):
    if len(files) != 4 or len({p.resolve() for p in files}) != 4:
        raise ValueError("specify four independent paths in A B B A order")
    tasks = bench.read(bench.DATA / "quick.jsonl")
    if len(tasks) != 30:
        raise ValueError("run prepare.py first")
    runs = []
    for path in files:
        if not path.is_file():
            raise FileNotFoundError(path)
        rows = bench.read(path)
        qwen_path.validate(rows, tasks, tag)
        if runs and qwen_path.changed_outputs(rows, runs[0]):
            raise ValueError(f"{path}: different outputs")
        if any(not 0 < r["first"] < r["seconds"] < float("inf") for r in rows):
            raise ValueError(f"{path}: invalid timing")
        runs.append(rows)
    return runs[0] + runs[3], runs[1] + runs[2]


def stats(rows):
    first = [r["first"] for r in rows]
    elapsed = sum(r["seconds"] for r in rows)
    return (
        elapsed,
        1000 * statistics.median(first),
        1000 * report.percentile(first, 0.95),
        sum(r["tokens"] - 1 for r in rows) / (elapsed - sum(first)),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs=4, type=Path)
    parser.add_argument("--tag", required=True, help="same --tag as qwen_path.py")
    args = parser.parse_args()
    try:
        a, b = load(args.files, args.tag)
    except (OSError, KeyError, ValueError, TypeError) as exc:
        parser.error(str(exc))
    print("group    arm   n   wall_s  TTFT50_ms TTFT95_ms  decode_tok/s")
    for group in ["all", "new", "rotate", "restore", "decode", "extend"]:
        for name, run in (("A", a), ("B", b)):
            rows = [r for r in run if group == "all" or r["group"] == group]
            wall, p50, p95, rate = stats(rows)
            print(f"{group:8} {name:3} {len(rows):3} {wall:8.3f} {p50:10.1f} {p95:9.1f} {rate:12.2f}")


if __name__ == "__main__":
    main()
