"""Audit the recorded run and recompute paired scores. No GPU or network required."""
import argparse
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parent
MAIN = sorted(f"{key}{i+1}" for key, n in [("ru", 8), ("extra", 3), ("check", 7),
                                           ("code", 3), ("tools", 3)] for i in range(n))
PLAIN = "ru2 ru5 ru8 extra1 extra2 extra3".split()
HARD = "crt1 crt2 subarray lanes loop conditional quota context".split()
RUNS = {
    "first": ("cases", MAIN, "auto64 cap1024 off cap256"),
    "second": ("cases", MAIN, "cap4096 low high auto64"),
    "xhigh": ("cases", MAIN, "xhigh"),
    "hard": ("hard", HARD, "auto64 cap1024 cap4096 low xhigh"),
    "mainAB": ("cases", MAIN, "xhigh auto64"),
    "hardAB": ("hard", HARD, "xhigh auto64"),
    "plain": ("cases", PLAIN, "auto64 cap1024 low high"),
    "plainX": ("cases", PLAIN, "xhigh"),
    "long": ("long", ["history"], "xhigh auto64"),
    "longBA": ("long", ["history"], "auto64 xhigh"),
}


def read(name):
    return [json.loads(line) for line in (ROOT / "results" / (name + ".jsonl")).read_text().splitlines()]


def score(rows):
    return f"{sum(r['ok'] for r in rows)}/{len(rows)}  {sum(r['seconds'] for r in rows):.4f}s"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inputs", type=Path, help="directory with rebuilt cases.json, hard.json and long.json")
    args = parser.parse_args()
    for entry in (ROOT / "SHA256SUMS").read_text().splitlines():
        digest, name = entry.split(maxsplit=1)
        if sha256((ROOT / name).read_bytes()).hexdigest() != digest:
            raise ValueError(f"{name} has changed")
    hashes, paired = {}, {"auto64": {}, "xhigh": {}}
    count = 0
    for name, (suite, cases, profiles) in RUNS.items():
        head, warm, *rows = read(name)
        if (head["info"], head["context"], head["kv"], head["drafter"], head["prefill"],
            head["plain"], head["profiles"], warm["case"]) != (
                "server", 409600, "seal2", "dflash2", 8192, cases == PLAIN, profiles.split(), "warmup"):
            raise ValueError(f"{name} has a different setup")
        if hashes.setdefault(suite, head["sha256"]) != head["sha256"]:
            raise ValueError(f"{name} has different inputs")
        order = []
        for i, case in enumerate(cases):
            group = head["profiles"]
            offset = (i + head["iteration"] - 1) % len(group)
            for profile in group[offset:] + group[:offset]:
                order.append((case, profile, case in PLAIN and not head["plain"]))
        if [(r["case"], r["profile"], r["observed"]) for r in rows] != order:
            raise ValueError(f"{name} has missing, reordered or mismatched tasks")
        count += len(rows)
        for profile in head["profiles"]:
            subset = [r for r in rows if r["profile"] == profile]
            print(name, profile, score(subset))
            if name in ("mainAB", "hardAB"):
                if any(r["cached"] != r["prompt"] for r in subset):
                    raise ValueError(f"{name} has a cold request")
                paired[profile].update((r["case"], r) for r in subset)
    if args.inputs:
        for suite, digest in hashes.items():
            if sha256((args.inputs / (suite + ".json")).read_bytes()).hexdigest() != digest:
                raise ValueError(f"{suite} does not match the recorded run")
    common = set.intersection(*[{k for k, r in arm.items() if r["ok"]} for arm in paired.values()])
    print(f"HTTP trials: {count}, paired successes: {len(common)}")
    for profile, arm in paired.items():
        times = sorted(arm[k]["seconds"] for k in common)
        failures = [k for k in arm if not arm[k]["ok"]]
        per_pass = sum(r["seconds"] for r in arm.values()) / (len(arm) - len(failures))
        print(profile, score(arm.values()), f"median={median(times):.5f}s p90={times[ceil(.9*len(times))-1]:.4f}s",
              f"total/pass={per_pass:.4f}s failed={failures}")
    for name in ("pi-auto64", "pi-xhigh", "pi-cap4096", "repeat-xhigh", "repeat-auto64", "pi-final"):
        rows = read(name)
        expected = "xhigh" if name == "pi-final" else name.split("-")[1]
        if [(r["case"], r["profile"]) for r in rows] != [(c, expected) for c in ("read", "edit", "reason")]:
            raise ValueError(f"{name} has invalid Pi tasks")
        print(name, score(rows))


if __name__ == "__main__":
    main()
