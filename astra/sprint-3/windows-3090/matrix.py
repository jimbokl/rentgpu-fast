"""Run the frozen HTTP experiment in a new directory, without modifying the reference."""
import argparse
from hashlib import sha256
import json
from math import ceil
import os
from pathlib import Path
import shutil
from statistics import median
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
SPRINT = HERE.parent
BENCH = SPRINT.parents[1] / "benchmarks"
sys.path.insert(0, str(SPRINT))
from summary import RUNS, PLAIN

ITERATIONS = {"second": 2, "plain": 2, "xhigh": 3, "plainX": 3, "longBA": 3,
              "mainAB": 4, "hardAB": 4}
SMOKE = ("cases", ["ru2", "check3", "tools1"], "xhigh auto64")


def schedule(mode, context):
    if mode == "smoke":
        return {"smoke": SMOKE}
    if mode == "pair":
        return {name: RUNS[name] for name in ("mainAB", "hardAB")}
    return {k: v for k, v in RUNS.items() if context == 409600 or v[0] != "long"}


def read(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def scores(rows):
    by_profile = {}
    for row in rows:
        by_profile.setdefault(row["profile"], []).append(row)
    result = {}
    for key, group in by_profile.items():
        result[key] = dict(passed=sum(r["ok"] for r in group), total=len(group),
                           seconds=round(sum(r["seconds"] for r in group), 4),
                           cached_inputs=sum(r["cached"] == r["prompt"] for r in group),
                           failed=[r["case"] for r in group if not r["ok"]])
    return result


def compare(rows):
    common = set.intersection(*[{r["case"] for r in rows if r["ok"] and r["profile"] == key}
                                for key in ("auto64", "xhigh")])
    result = scores(rows)
    for profile in result:
        times = sorted(r["seconds"] for r in rows if r["profile"] == profile and r["case"] in common)
        result[profile].update(common=len(times), median_s=median(times) if times else None,
                               p90_s=times[ceil(.9 * len(times)) - 1] if times else None)
    return result


def run(mode, context, output, work):
    env = dict(os.environ, PYTHONPATH=str(BENCH), PYTHONUTF8="1")
    if sha256((BENCH / "run.py").read_bytes()).hexdigest() != (
            "3922889146fa2434b1b5fe7349da05af9af1ec23d48231755ebcaf6dee978074"):
        raise ValueError("benchmarks/run.py differs from the original experiment")
    shutil.copyfile(HERE / "cases.json", work / "cases.json")

    def execute(script, *args, stdout=None):
        subprocess.run([sys.executable, "-B", str(SPRINT / script), *args],
                       cwd=work, env=env, stdout=stdout, check=True)

    execute("holdout.py")
    execute("summary.py", "--inputs", str(work), stdout=subprocess.DEVNULL)
    print("All three input hashes and the RTX 4090 reference verified.", flush=True)
    if mode == "check":
        return
    output.mkdir(parents=True, exist_ok=False)
    report = dict(mode=mode, context=context, trials=0, series={})
    paired = []
    for name, (suite, cases, profiles) in schedule(mode, context).items():
        args = ["--suite", suite + ".json", "--context", str(context), "--timeout", "240",
                "--iteration", str(ITERATIONS.get(name, 1)), "--profiles", *profiles.split()]
        if cases == PLAIN:
            args.append("--plain")
        if name == "smoke" or cases == PLAIN:
            args.extend(["--only", *cases])
        print("Running", name, flush=True)
        path = output / (name + ".jsonl")
        with path.open("x") as stream:
            execute("gpu.py", *args, stdout=stream)
        header, warmup, *rows = read(path)
        keys = {(r["case"], r["profile"]) for r in rows}
        if (header["context"] != context or warmup["case"] != "warmup" or
                len(rows) != len(keys) or keys != {(c, p) for c in cases for p in profiles.split()}):
            raise ValueError(f"{name} incomplete")
        report["series"][name] = scores(rows)
        report["trials"] += len(rows)
        if name in ("mainAB", "hardAB"):
            paired.extend(rows)
        print(name, report["series"][name], flush=True)
    if paired:
        report["paired"] = compare(paired)
        baseline = [r for f in ("mainAB", "hardAB")
                    for r in read(SPRINT / "results" / (f + ".jsonl"))[2:]]
        report["reference_4090_409600"] = compare(baseline)
        report["same_window_and_full_cache"] = (
            context == 409600 and all(r["cached"] == r["prompt"] for r in paired))
        print("Paired:", report["paired"])
    (output / "summary.json").write_text(json.dumps(report, indent=2) + "\n")
    print(output / "summary.json")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["check", "smoke", "pair", "full"])
    parser.add_argument("--context", type=int, choices=[204800, 409600], default=409600)
    parser.add_argument("--output", type=Path)
    opt = parser.parse_args()
    if opt.mode != "check" and not opt.output:
        parser.error("--output must point to a new directory")
    with tempfile.TemporaryDirectory(prefix="astra-inputs-") as temp:
        run(opt.mode, opt.context, opt.output, Path(temp))
