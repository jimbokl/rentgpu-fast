"""One-command local run for an OpenAI-compatible chat server."""

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import bench
import prepare
import report
from bench import DATA, OUT, read

ROOT = Path(__file__).resolve().parent


def run_grade(run, tasks, ref=None):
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
        cmd + ["grade.py", run, "--tasks", tasks.as_posix()] + (["--out", ref.as_posix()] if ref else []),
        check=True,
    )


def main():
    os.chdir(ROOT)
    p = argparse.ArgumentParser(description=__doc__)
    bench.arguments(p)
    p.add_argument(
        "--suite",
        default="quick",
        choices=[
            *PACKS,
            "smoke",
            "quick",
            "holdout",
            "full",
            "zero",
            "local",
            "local-repair",
            "purpose",
            "replay",
            "think",
            "think65",
            "think65-smoke",
            "speed",
            "context",
        ],
    )
    p.add_argument("--against", type=Path, help="an earlier .metrics.jsonl on the identical suite")
    p.add_argument("--min-pass", type=float, help="nonzero exit below this percent on all applicable checks")
    p.add_argument("--max-p95", type=float, help="nonzero exit above this client latency in seconds")
    p.add_argument("--skip-warmup", action="store_true")
    args = p.parse_args()
    if args.min_pass is not None and (not 0 <= args.min_pass <= 100 or args.suite == "speed"):
        p.error("--min-pass needs a graded suite and a percentage from 0 to 100")
    prepare.main()
    if args.suite in PACKS and (args.min_pass is not None or args.max_p95 is not None):
        p.error("set thresholds on an individual suite")
    runs = list(plan(args))
    for run in runs:
        if run.against and not run.against.is_file():
            p.error(f"missing baseline: {run.against}")
    url, model = bench.connection(args)
    for run in runs:
        execute(run, url, model, p)


PACKS = {
    "daily": ("quick", "purpose", "speed"),
    "series": ("full", "local", "local-repair", "purpose", "speed", "context"),
}


def plan(args):
    if args.suite not in PACKS:
        yield args
        return
    root = args.name or args.backend
    ext = ".metrics.jsonl"
    if args.against and not args.against.name.endswith(ext):
        raise ValueError("use the full baseline .metrics.jsonl as the prefix for the set")
    for suite in PACKS[args.suite]:
        item = argparse.Namespace(**vars(args))
        item.suite = suite
        suffix = {"quick": "-daily", "full": ""}.get(suite, "-" + suite)
        item.name = root + suffix.removesuffix("-repair")
        if args.against:
            item.against = args.against.with_name(args.against.name.removesuffix(ext) + suffix + ext)
        yield item


def execute(args, url, model, p):
    repair = args.suite == "local-repair"
    s = "local" if repair else args.suite
    name = args.name or args.backend + ("" if s == "full" else "-" + s)
    path = DATA / (("tasks" if s == "full" else s) + ".jsonl")
    if not path.exists():
        p.error("build the fresh inputs first")
    tasks = read(path)
    if s.startswith("think65"):
        if args.backend == "generic":
            p.error("think65 requires a compatible backend")
        if (
            args.backend == "rosetta"
            and model.startswith("rosetta-")
            and not model.endswith(("-long", "-c98304"))
        ):
            p.error("switch to rosetta-65k with 81920 context for this suite")
    if not args.skip_warmup and not (OUT / (name + ".jsonl")).exists():
        warm = dict(
            id="warm", messages=[dict(role="user", content="Return just the word READY.")], max_tokens=32
        )
        r = bench.ask(url, model, warm, args.backend)
        print("warm-up (excluded)", round(r["seconds"], 3), "seconds")
    start = time.perf_counter()
    bench.run(tasks, name, args.backend, url, model, s.startswith("think"), args.workers)
    ref = OUT / ("reference.grades.jsonl" if s == "full" else "reference-" + s + ".grades.jsonl")
    if s in ("full", "quick", "holdout", "smoke", "zero"):
        ref = Path("fixtures/reference.jsonl")
    elif s == "local" and path.read_bytes() == Path("fixtures/local.jsonl").read_bytes():
        ref = Path("fixtures/reference-local.jsonl")
    elif s.startswith("think") or s == "local":
        if s == "local":
            ref = OUT / (
                "reference-local-" + hashlib.sha256(path.read_bytes()).hexdigest()[:16] + ".grades.jsonl"
            )
        run_grade("reference", path, ref)
    if s != "speed":
        run_grade(name, path)
    if repair:
        import repair as feedback

        feedback.run(name, args.backend, url, model, args.workers)
        name += "-repair"
    rows = report.merge(name, tasks, ref)
    report.export(name, rows)
    print(
        f"This invocation including checks (excluding setup, warm-up, bootstrap): {time.perf_counter() - start:.2f} s"
    )
    meta = OUT / (name + ".meta.json")
    if meta.exists() and args.workers > 1:
        wall = json.loads(meta.read_bytes()).get("wall_seconds")
        if wall:
            print(
                f"All {args.workers} streams combined: {sum(r['tokens'] for r in rows) / wall:.2f} tok/s, {wall:.3f} s elapsed"
            )
    if args.against:
        diff = report.compare(args.against, OUT / (name + ".metrics.jsonl"))
        (OUT / (name + ".diff.json")).write_text(json.dumps(diff, indent=2))
    stats = report.summary(rows)
    group = {"speed": "speed", "purpose": "purpose", "replay": "rentgpu"}.get(s, "RE")
    target = report.metrics(rows) if s == "context" else stats[group]
    passed, n = target["strict"]
    if args.min_pass is not None and (not n or 100 * passed / n < args.min_pass):
        sys.exit(f"Pass threshold not met: {passed}/{n}")
    if args.max_p95 is not None and target["latency95"] > args.max_p95:
        sys.exit("Latency threshold not met")


if __name__ == "__main__":
    main()
