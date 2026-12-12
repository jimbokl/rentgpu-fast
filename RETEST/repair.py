"""Up to three attempts on local functions. Select using separate probes, never the final grades."""

import argparse
import hashlib
import os
import re
import subprocess
import sys

import bench
from bench import DATA, OUT, line, read
from tools.official.train.prompts import build_cegar_repair_messages


def grade(name, path, probe=False):
    if sys.platform == "win32":
        cmd = [
            "wsl",
            "-d",
            os.getenv("RETEST_DISTRO", "Ubuntu-24.04"),
            "--",
            os.getenv("RETEST_PYTHON", "/opt/retest-venv/bin/python"),
        ]
    else:
        cmd = [sys.executable]
    subprocess.run(
        cmd + ["grade.py", name, "--tasks", path.as_posix()] + (["--probe"] if probe else []), check=True
    )


def by_id(path):
    return {x["id"]: x for x in read(path)}


def correction(original, answer, probe):
    # Hide the names used by the local reference in the probe description.
    feedback = probe["diagnostic"]
    feedback = re.sub(r"([,(] )?\b[a-zA-Z_]\w*=(?=[\[\d-])", lambda m: m.group(1) or "", feedback)
    messages = build_cegar_repair_messages(original["messages"], answer["text"], feedback)
    return dict(original, messages=messages)


def main():
    p = argparse.ArgumentParser()
    bench.arguments(p)
    args = p.parse_args()
    base = args.name or args.backend + "-local"
    if not re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9_.-]*", base):
        p.error("invalid name")
    url, model = bench.connection(args)
    run(base, args.backend, url, model, args.workers)


def run(base, backend, url, model, workers):
    source = DATA / "local.jsonl"
    tasks = by_id(source)
    chosen = by_id(OUT / (base + ".jsonl"))
    if not tasks or set(tasks) != set(chosen):
        raise ValueError("first finish the local suite")
    if any(a["model"] != model or a["workers"] != workers for a in chosen.values()):
        raise ValueError("use the same configuration for all attempts")
    costs = {k: [a["seconds"]] for k, a in chosen.items()}
    active = base
    path = source
    for turn in (2, 3):
        grade(active, path, probe=True)
        probes = by_id(OUT / (active + ".probe.jsonl"))
        retries = [correction(tasks[k], chosen[k], g) for k, g in probes.items() if not g["passed"]]
        if not retries:
            break
        active = base + "-turn" + str(turn)
        path = DATA / (active + ".jsonl")
        path.write_bytes("".join(map(line, retries)).encode())
        attempts = bench.run(retries, active, backend, url, model, False, workers)
        for k, r in by_id(attempts).items():
            chosen[k] = r
            costs[k].append(r["seconds"])
    name = base + "-repair"
    combined = []
    for k, t in tasks.items():
        a = chosen[k]
        combined.append(
            dict(
                a,
                turn_hash=a["hash"],
                hash=hashlib.sha256(line(t).encode()).hexdigest(),
                turns=len(costs[k]),
                seconds=sum(costs[k]),
            )
        )
    (OUT / (name + ".jsonl")).write_bytes("".join(map(line, combined)).encode())
    grade(name, source)


if __name__ == "__main__":
    main()
