"""Offline comparisons of Qwen decode runs and optional per-round S4 diagnostics."""

import argparse
import collections
import math
from pathlib import Path

import bench
import qwen_decode as d


def read_run(path, take=None):
    if not path.is_file():
        raise FileNotFoundError(path)
    rows = bench.read(path)
    if not rows or len(rows) % 8:
        raise ValueError(f"{path}: incomplete series")
    repeats = len(rows) // 8
    groups = ["prose", "analysis", "code", *(["RE"] * 5)]
    if take is None:
        take = repeats
    if not 1 <= take <= repeats:
        raise ValueError(f"{path}: invalid repeat count")
    if len({r["model"] for r in rows}) != 1 or len({r["task"] for r in rows}) != 8:
        raise ValueError(f"{path}: mixed model or wrong number of tasks")
    for start, group in enumerate(groups):
        block = rows[start * repeats : (start + 1) * repeats]
        keys = ("id", "task", "prompt", "answer", "tokens", "finish")
        if len({tuple(x[key] for key in keys) for x in block}) != 1:
            raise ValueError(f"{path}: inconsistent repeats")
        for i, x in enumerate(block):
            if (
                x["group"] != group
                or x["iteration"] != i
                or x["prompt"] <= 0
                or x["cached"] != x["prompt"]
            ):
                raise ValueError(f"{path}: wrong order or cache")
            if x["tokens"] <= 1 or not 0 < x["first"] < x["elapsed"] < math.inf:
                raise ValueError(f"{path}: invalid timing")
    return [r for r in rows if r["iteration"] < take]


def compare(paths, take=None):
    if len(paths) < 2 or len(set(p.resolve() for p in paths)) != len(paths):
        raise ValueError("use at least two distinct files")
    runs = [read_run(p, take) for p in paths]
    for path, rows in zip(paths[1:], runs[1:]):
        mismatch = d.compare(rows, runs[0])
        if mismatch:
            raise ValueError(f"{path}: changed answers at {mismatch}")
    # Reference first and last for A/B/.../A, first alone for a single A/B pair.
    ref = runs[0] + (runs[-1] if len(paths) > 2 else [])
    for path, rows in zip(paths, runs):
        print(path.name)
        d.summary(rows, ref)


def parse_trace(lines, rows):
    """Align a dedicated S4 diagnostic log, excluding one priming request per prompt."""
    batches = []
    current = {}
    for line in lines:
        if line.startswith("[rengine:round] "):
            fields = dict(x.split("=") for x in line.split()[1:])
            k = int(fields["k"])
            if k in current or not 0 <= k <= 7:
                raise ValueError("duplicate or invalid width")
            rec = {key: int(fields[key]) for key in ("k", "n", "accepted", "emitted")}
            for key in ("draft_us", "verify_us"):
                rec[key] = float(fields[key])
                if not 0 <= rec[key] < math.inf:
                    raise ValueError("invalid round timing")
            if not (
                rec["n"] > 0
                and 0 <= rec["accepted"] <= k * rec["n"]
                and rec["n"] <= rec["emitted"] <= rec["n"] + rec["accepted"]
            ):
                raise ValueError("inconsistent round counts")
            current[k] = rec
        elif line.startswith("[rengine:end] generated="):
            if not current or int(line.split("=")[-1]) != 1 + sum(
                r["emitted"] for r in current.values()
            ):
                raise ValueError("missing rounds")
            batches.append(list(current.values()))
            current = {}
    if current or len(batches) != len(rows) + sum(r["iteration"] == 0 for r in rows):
        raise ValueError("unexpected number of requests")
    output = []
    it = iter(batches)
    for row in rows:
        if row["iteration"] == 0:
            next(it)
        rounds = next(it)
        if sum(r["emitted"] for r in rounds) + 1 != row["tokens"]:
            raise ValueError("unmatched token counts")
        output.append(dict(id=row["id"], iteration=row["iteration"], rounds=rounds))
    return output


def trace_summary(batches):
    widths = collections.defaultdict(collections.Counter)
    for batch in batches:
        for record in batch["rounds"]:
            widths[record["k"]].update(record)
    print("k rounds accepted emitted draft_us/round verify_us/round")
    for k, s in sorted(widths.items()):
        n = s["n"]
        print(
            k,
            n,
            s["accepted"],
            s["emitted"],
            round(s["draft_us"] / n),
            round(s["verify_us"] / n),
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "files", nargs="+", type=Path, help="A B ... A or A B, in run order"
    )
    parser.add_argument(
        "--take", type=int, help="compare this many initial repeats of each prompt"
    )
    parser.add_argument(
        "--trace", type=Path, help="dedicated S4 server log for one run"
    )
    parser.add_argument(
        "--out", type=Path, help="write anonymized timing rows to a new file"
    )
    args = parser.parse_args()
    try:
        if args.trace:
            if len(args.files) != 1 or args.take is not None:
                parser.error("--trace requires one full run")
            with args.trace.open(encoding="utf-8") as f:
                batches = parse_trace(f, read_run(args.files[0]))
            trace_summary(batches)
            if args.out:
                with args.out.open("x", encoding="ascii") as f:
                    for b in batches:
                        f.write(bench.line(b))
        elif args.out:
            parser.error("--out requires --trace")
        else:
            compare(args.files, args.take)
    except (OSError, KeyError, ValueError, TypeError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
