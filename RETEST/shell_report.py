"""Paired latency analysis for shell_ab. The exported data contains no prompts or answers."""

from collections import defaultdict
import random
from statistics import median

from bench import OUT, SEED, read, line
import report


def collect(name):
    rows = []
    baseline = None
    for rep in (1, 2):
        pairs = {}
        for client in ("direct", "rengine"):
            label = f"{name}-{client}-{rep}"
            raw = report.index(read(OUT / (label + ".jsonl")))
            metrics = read(OUT / (label + ".metrics.jsonl"))
            if not metrics or set(raw) != set(report.index(metrics)):
                raise ValueError("incomplete measurements")
            if baseline is None:
                baseline = metrics
            report.paired(baseline, metrics, iterations=1)
            for item in metrics:
                r = raw[item["id"]]
                if r["hash"] != item["hash"] or item["model"] != baseline[0]["model"]:
                    raise ValueError("incompatible results")
                row = {
                    k: item[k]
                    for k in (
                        "id",
                        "cluster",
                        "strict",
                        "seconds",
                        "ttft",
                        "text_s",
                        "tokens",
                        "cached_tokens",
                        "input_tokens",
                        "model",
                    )
                }
                row.update(client=client, rep=rep, **{k: r[k] for k in ("position", "wall", "wall_first")})
                rows.append(row)
                pairs.setdefault(item["id"], []).append((row, r["text"]))
        for (a, x), (b, y) in pairs.values():
            if a["position"] == b["position"] or a["input_tokens"] != b["input_tokens"]:
                raise ValueError("unbalanced pair")
            a["identical"] = b["identical"] = x == y
    return rows


def interval(rows):
    groups = defaultdict(list)
    for r in rows:
        groups[r["cluster"]].append(r["wall"] * (1 if r["client"] == "rengine" else -1))
    vals = [(sum(v) * 1000, len(v) // 2) for v in groups.values()]

    def delta(items):
        return sum(x for x, n in items) / sum(n for x, n in items)

    rng = random.Random(SEED)
    values = [delta(rng.choices(vals, k=len(vals))) for _ in range(5000)]
    return delta(vals), report.percentile(values, 0.025), report.percentile(values, 0.975)


def table(rows):
    seen = set()
    for r in rows:
        key = (r["client"], r["id"], r["position"])
        if key in seen:
            raise ValueError("each client must run both first and second on every prompt")
        seen.add(key)
    ids = {r["id"] for r in rows}
    if not ids or len(seen) != 4 * len(ids):
        raise ValueError("incomplete crossover")
    lines = [
        "## Seppia S4 vs REngine + Seppia S4",
        "",
        "| Order | Client | Passed | Total s | p50 ms | p95 ms | Visible p50 ms | Decode tok/s | E2E tok/s | Cached % | Outside stream p50 ms |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for pos, title in [(0, "All"), (1, "First"), (2, "Second")]:
        for client in ("direct", "rengine"):
            g = [r for r in rows if r["client"] == client and (pos == 0 or r["position"] == pos)]
            w = [r["wall"] for r in g]
            first = median(r["wall_first"] for r in g) * 1000
            extra = median(r["wall"] - r["seconds"] for r in g) * 1000
            decode = sum(r["tokens"] - 1 for r in g) / sum(r["seconds"] - r["ttft"] for r in g)
            rate = sum(r["tokens"] for r in g) / sum(w)
            cache = 100 * sum(r["cached_tokens"] for r in g) / sum(r["input_tokens"] for r in g)
            lines.append(
                f"| {title} | {client} | {sum(r['strict'] for r in g)}/{len(g)} | {sum(w):.3f} | {median(w) * 1000:.2f} | {report.percentile(w, 0.95) * 1000:.2f} | {first:.2f} | {decode:.2f} | {rate:.2f} | {cache:.2f} | {extra:.2f} |"
            )
    same = sum(r["identical"] for r in rows if r["client"] == "direct")
    mid, lo, hi = interval(rows)
    lines.extend(
        [
            "",
            f"Identical visible answers in {same}/{len(rows) // 2} pairs. Mean wall time change with REngine {mid:+.2f} ms per call, 95% paired bootstrap CI [{lo:+.2f}, {hi:+.2f}] ms.",
        ]
    )
    return "\n".join(lines) + "\n"


def summarize(name):
    rows = collect(name)
    text = table(rows)
    (OUT / (name + ".pairs.jsonl")).write_bytes("".join(map(line, rows)).encode())
    (OUT / (name + ".md")).write_bytes(text.encode())
    print(text)
