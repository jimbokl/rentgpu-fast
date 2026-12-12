"""Merge results, compare matched cohorts, and write portable reports without raw model output."""

import argparse
import csv
import hashlib
import json
import math
import random
import statistics
from collections import Counter, defaultdict
from pathlib import Path

from bench import OUT, SEED, line, read


def index(rows):
    by_key = {r["id"]: r for r in rows}
    if len(by_key) != len(rows):
        raise ValueError("duplicate task IDs")
    return by_key


def percentile(values, q):
    a = sorted(v for v in values if v is not None)
    if not a:
        return None
    h = (len(a) - 1) * q
    i = int(h)
    return a[i] + (a[math.ceil(h)] - a[i]) * (h - i)


def merge(name, tasks, ref_path):
    answers = index(read(OUT / (name + ".jsonl")))
    grades = index(read(OUT / (name + ".grades.jsonl")))
    reference = index(read(ref_path))
    rows = []
    for t in tasks:
        k = t["id"]
        a = answers[k]
        h = hashlib.sha256(line(t).encode()).hexdigest()
        if h != a["hash"]:
            raise ValueError("task mismatch " + k)
        runtime = a.get("timings") or {}
        base = dict(
            id=k,
            suite=t["suite"],
            cluster=t["cluster"],
            opt=t["opt"],
            hash=h,
            model=a["model"],
            seconds=a["seconds"],
            ttft=a["ttft"],
            text_s=a["text_s"],
            finish=a["finish"],
            tokens=a["usage"]["completion_tokens"],
            input_tokens=a["usage"]["prompt_tokens"],
            cached_tokens=(a["usage"].get("prompt_tokens_details") or {}).get("cached_tokens"),
            reasoning_tokens=(a["usage"].get("completion_tokens_details") or {}).get("reasoning_tokens"),
            prefill_tokens=runtime.get("prompt_n"),
            prefill_ms=runtime.get("prompt_ms"),
            draft_tokens=runtime.get("draft_n"),
            draft_accepted=runtime.get("draft_n_accepted"),
            chars=len(a["text"]),
            workers=a["workers"],
            thinking=a["thinking"],
            turns=a.get("turns", 1),
        )
        if t["suite"] == "speed":
            rows.append(base)
            continue
        g = grades[k]
        if h != g["hash"] or g["answer_hash"] != hashlib.sha256(a["text"].encode()).hexdigest():
            raise ValueError("stale grade " + k)
        simple = t["suite"] in ("rentgpu", "purpose", "recall", "edit-long")
        c = None if simple else reference[k]
        if not simple and c["hash"] != h:
            raise ValueError("stale reference " + k)
        if not simple and (g.get("oracle", c.get("oracle")) != c.get("oracle") or not c.get("oracle")):
            raise ValueError("different verification inputs " + k)
        eligible = simple or c["passed"]
        unit_ok = not simple and c["unit"] == "pass"
        matched = bool(g["passed"]) if eligible else None
        unit = (g["unit"] == "pass") if unit_ok else None
        rows.append(
            dict(
                base,
                compiled=g["compiled"],
                match=matched,
                unit=unit,
                stage=g["stage"],
                artifacts=g.get("artifacts"),
                valid=g.get("valid"),
                matched=g.get("matched"),
                oracle=None if simple else c.get("oracle"),
                ref_valid=None if simple else c["valid"],
                ref_reason=None if simple else c["stage"],
                strict=all(x for x in (matched, unit) if x is not None) if eligible or unit_ok else None,
            )
        )
    if not rows or len(set(r["model"] for r in rows)) != 1:
        raise ValueError("empty or mixed models")
    return rows


def metrics(rows):
    def score(key):
        values = [a[key] for a in rows if a.get(key) is not None]
        return [sum(values), len(values)]

    tokens = sum(a["tokens"] for a in rows)
    seconds = sum(a["seconds"] for a in rows)
    measured = [a for a in rows if a["ttft"] is not None and a["seconds"] > a["ttft"] and a["tokens"] > 1]
    decode_s = sum(a["seconds"] - a["ttft"] for a in measured)
    single = all(r["workers"] == 1 for r in rows)
    repaired = any(r["turns"] > 1 for r in rows)

    def total(field):
        if not repaired and all(a.get(field) is not None for a in rows):
            return sum(a[field] for a in rows)
        return None

    chars = total("chars")
    inputs = total("input_tokens")
    cached = total("cached_tokens")
    prompt = total("prefill_tokens")
    prompt_ms = total("prefill_ms")
    draft = total("draft_tokens")
    accepted = total("draft_accepted")
    # Client-side throughput is meaningful only on sequential, single-turn requests.
    return dict(
        n=len(rows),
        prefill_s=1000 * prompt / prompt_ms if prompt is not None and prompt_ms and single else None,
        draft_pct=100 * accepted / draft if draft and accepted is not None else None,
        seconds=round(seconds, 3),
        latency50=percentile((a["seconds"] for a in rows), 0.5),
        latency95=percentile((a["seconds"] for a in rows), 0.95),
        ttft50=None if repaired else percentile((a["ttft"] for a in rows), 0.5),
        ttft95=None if repaired else percentile((a["ttft"] for a in rows), 0.95),
        visible50=None if repaired else percentile((a.get("text_s") for a in rows), 0.5),
        visible95=None if repaired else percentile((a.get("text_s") for a in rows), 0.95),
        empty=None if repaired else sum(a.get("chars") == 0 for a in rows),
        longest=None if repaired else max(a["tokens"] for a in rows),
        tokens=None if repaired else tokens,
        input_tokens=inputs,
        cached_tokens=cached,
        cached_pct=100 * cached / inputs if cached is not None and inputs else None,
        reasoning_tokens=total("reasoning_tokens"),
        chars_s=chars / seconds if single and seconds and chars is not None else None,
        tokens_s=tokens / seconds if seconds and single and not repaired else None,
        decode_s=sum(a["tokens"] - 1 for a in measured) / decode_s
        if single and not repaired and decode_s
        else None,
        solved_min=score("strict")[0] * 60 / seconds
        if single and seconds and score("strict")[1] and not repaired
        else None,
        compiled=score("compiled"),
        match=score("match"),
        unit=score("unit"),
        strict=score("strict"),
        finishes=dict(Counter(a["finish"] for a in rows)),
        stages=dict(Counter(a.get("stage") for a in rows)),
        attempts=sum(a["turns"] for a in rows),
    )


def paired(left, right, metric="strict", iterations=5000):
    a, b = index(left), index(right)
    if a.keys() != b.keys():
        raise ValueError("different task cohorts")
    groups = defaultdict(list)
    for k in sorted(a):
        if a[k]["hash"] != b[k]["hash"]:
            raise ValueError("different prompt " + k)
        if a[k].get("oracle") != b[k].get("oracle"):
            raise ValueError("different verification inputs " + k)
        if any(a[k].get(s) != b[k].get(s) for s in ("cluster", "suite", "opt")):
            raise ValueError("different group " + k)
        x, y = a[k].get(metric), b[k].get(metric)
        if (x is None) != (y is None):
            raise ValueError("different eligibility " + k)
        if x is not None:
            groups[a[k]["cluster"]].append(int(y) - int(x))
    if not groups:
        return None
    values = [(sum(v), len(v)) for v in groups.values()]
    deltas = [v for g in groups.values() for v in g]
    rng = random.Random(SEED)
    estimates = []
    for _ in range(iterations):
        diff, count = zip(*rng.choices(values, k=len(values)))
        estimates.append(100 * sum(diff) / sum(count))
    return dict(
        n=len(deltas),
        clusters=len(values),
        only_a=deltas.count(-1),
        only_b=deltas.count(1),
        pp=100 * statistics.mean(deltas),
        low=percentile(estimates, 0.025),
        high=percentile(estimates, 0.975),
    )


def cohorts(rows):
    groups = defaultdict(list)
    for r in rows:
        groups[r["suite"]].append(r)
        if r["suite"] not in ("rentgpu", "purpose", "speed", "recall", "edit-long"):
            groups["RE"].append(r)
            groups[r["opt"]].append(r)
        if r["suite"] == "speed":
            groups[r["cluster"]].append(r)
    return groups


def summary(rows):
    return {k: metrics(v) for k, v in cohorts(rows).items()}


def fmt(value):
    if isinstance(value, list):
        return f"{value[0]}/{value[1]}" if value[1] else "—"
    return "—" if value is None else f"{value:.3f}"


def table(name, stats):
    lines = [
        "## " + name,
        "",
        "| Suite | N | Built | Match | Units | All checks | p50 s | p95 s | TTFT p50 s | Visible p50 s | Decode tok/s | E2E tok/s | E2E chars/s | Cached % | Passed/min |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for group, m in stats.items():
        fields = "compiled match unit strict latency50 latency95 ttft50 visible50 decode_s tokens_s chars_s cached_pct solved_min".split()
        lines.append(f"| {group} | {m['n']} | " + " | ".join(fmt(m[k]) for k in fields) + " |")
    if any(v["prefill_s"] is not None or v["draft_pct"] is not None for v in stats.values()):
        lines.extend(
            [
                "",
                "Server counters for uncached input and speculative decoding",
                "",
                "| Suite | Prefill tok/s | Draft accepted % |",
                "|---|---:|---:|",
            ]
        )
        for group, m in stats.items():
            lines.append(f"| {group} | {fmt(m['prefill_s'])} | {fmt(m['draft_pct'])} |")
    return "\n".join(lines) + "\n"


def export(name, rows):
    stats = summary(rows)
    with (OUT / (name + ".csv")).open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=sorted({k for r in rows for k in r}))
        w.writeheader()
        w.writerows(rows)
    (OUT / (name + ".summary.json")).write_text(json.dumps(stats, indent=2))
    (OUT / (name + ".metrics.jsonl")).write_bytes("".join(map(line, rows)).encode())
    text = table(name, stats)
    (OUT / (name + ".md")).write_text(text, encoding="utf-8")
    print(text)


def compare(first, second, show_tables=False):
    a, b = [read(Path(n)) for n in (first, second)]
    if not a or not b:
        raise ValueError("no metrics")
    paired(a, b, iterations=1)
    if show_tables:
        for label, path, rows in (("A", first, a), ("B", second, b)):
            print(table(label + " · " + Path(path).name, summary(rows)))
    ga, gb = cohorts(a), cohorts(b)
    results = {
        g: {metric: paired(ga[g], gb[g], metric) for metric in ("strict", "match", "unit")} for g in ga
    }
    print("B vs A · strict · paired 95% bootstrap by source function")
    for group, stats in results.items():
        s = stats["strict"]
        if s:
            print(
                f"{group:20} {s['pp']:+6.2f} pp [{s['low']:+6.2f}, {s['high']:+6.2f}]"
                f"  A only {s['only_a']}  B only {s['only_b']}  n={s['n']}"
            )
    return results


def locate(label):
    p = Path(label)
    if p.is_file():
        return p
    for folder in (OUT, Path("reports/3090")):
        candidate = folder / (label + ".metrics.jsonl")
        if candidate.is_file():
            return candidate
    raise FileNotFoundError("missing metrics for " + label)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("name")
    p.add_argument("--compare", help="compare two existing runs or .metrics.jsonl files, no API requests")
    p.add_argument("--tasks", default="data/tasks.jsonl")
    p.add_argument("--reference", default="fixtures/reference.jsonl")
    p.add_argument("--against", type=Path)
    args = p.parse_args()
    if args.compare:
        compare(locate(args.name), locate(args.compare), show_tables=True)
        p.exit()
    export(args.name, merge(args.name, read(Path(args.tasks)), Path(args.reference)))
    if args.against:
        diff = compare(args.against, OUT / (args.name + ".metrics.jsonl"))
        (OUT / (args.name + ".diff.json")).write_text(json.dumps(diff, indent=2))
