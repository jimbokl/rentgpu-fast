"""Rank matched, single-stream profiles by verified answers per minute."""

import argparse
import re
from bench import OUT, read
from report import cohorts, locate, metrics, paired, fmt


def table(rows_by_run, group="RE"):
    if not rows_by_run:
        raise ValueError("no measurements")
    items = []
    baseline = None
    for name, run in rows_by_run.items():
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", name):
            raise ValueError("use run labels")
        rows = cohorts(run).get(group, [])
        if not rows or len(set(r["model"] for r in rows)) != 1:
            raise ValueError(f"{name}: missing suite or mixed models")
        if any(r["workers"] != 1 or r["turns"] != 1 for r in rows):
            raise ValueError(f"{name}: use single-stream, single-attempt measurements")
        if baseline is None:
            baseline = rows
        delta = paired(baseline, rows)
        stats = metrics(rows)
        if not delta:
            raise ValueError("choose a suite with accuracy checks")
        items.append((name, stats, delta))

    def sort_key(v):
        return (-v[1]["solved_min"], -v[1]["strict"][0])

    output = [
        f"### {group} · {len(baseline)}",
        "",
        "| Run | Passed | Δ pp [95%] | A only | B only | p50 s | p95 s | TTFT s | Decode tok/s | E2E tok/s | Chars/s | Cached % | Passed/min |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for name, m, d in sorted(items, key=sort_key):
        diff = f"{d['pp']:+.1f} [{d['low']:+.1f}, {d['high']:+.1f}]"
        if name == items[0][0]:
            diff = "A"
        vals = [
            fmt(m[k])
            for k in (
                "latency50",
                "latency95",
                "ttft50",
                "decode_s",
                "tokens_s",
                "chars_s",
                "cached_pct",
                "solved_min",
            )
        ]
        output.append(
            f"| {name} | {fmt(m['strict'])} | {diff} | {d['only_a']} | {d['only_b']} | "
            + " | ".join(vals)
            + " |"
        )
    return "\n".join(output) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline")
    parser.add_argument("others", nargs="+")
    parser.add_argument(
        "--group", default="RE", help="RE, zerocontam, mbpp, humaneval_track_b, O0, O2, purpose..."
    )
    parser.add_argument("--name", default="matrix")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", args.name):
        parser.error("invalid output label")
    labels = [args.baseline, *args.others]
    if len(set(labels)) != len(labels):
        parser.error("duplicate label")
    text = table({n: read(locate(n)) for n in labels}, args.group)
    print(text)
    OUT.mkdir(exist_ok=True)
    (OUT / (args.name + ".matrix.md")).write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
