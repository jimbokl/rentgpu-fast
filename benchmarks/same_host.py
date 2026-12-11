"""Compare Strata and Seppia sequentially on an already rented Linux RTX 4090."""

import argparse
from contextlib import ExitStack, contextmanager, suppress
import csv
import fcntl
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

from compare import compare, load as load_benchmark
from run import MODEL, get, load_replays


HERE = Path(__file__).resolve().parent
REPO = HERE.parent
CONTEXT = 204800
PROFILES = (
    ("strata", "strata", 8098, ("profile.json",)),
    ("seppia", "cloud", 8099, ("range-download.py", "shard-sizes.txt", "runtime.sha256")),
)
LAUNCH_FILES = ("setup-cloud.sh", "prepare-cloud.sh", "start-cloud.sh")
MANIFEST = "host.json"


def gpu_snapshot():
    command = ["nvidia-smi", "--query-gpu=name,uuid,driver_version,memory.total",
               "--format=csv,noheader,nounits"]
    rows = list(csv.reader(subprocess.check_output(command, text=True, timeout=10).splitlines()))
    if len(rows) != 1 or len(rows[0]) != 4 or rows[0][0].strip() != "NVIDIA GeForce RTX 4090":
        raise RuntimeError("The benchmark expects one RTX 4090 on a dedicated Linux host.")
    return dict(zip(("gpu", "uuid", "driver", "memory_mib"), (field.strip() for field in rows[0])))


def wait_gpu_idle(timeout=30):
    end = time.monotonic() + timeout
    while True:
        output = subprocess.check_output(
            ["nvidia-smi", "--query-compute-apps=pid", "--format=csv,noheader,nounits"], text=True, timeout=10,
        ).strip()
        if output in ("", "No running processes found"):
            return
        if time.monotonic() >= end:
            raise RuntimeError("The GPU has an active compute process. The next profile was not started.")
        time.sleep(1)


@contextmanager
def process_group(command, cwd, out=None):
    process = subprocess.Popen(command, cwd=cwd, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
    try:
        yield process
    finally:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            process.poll()
            try:
                os.killpg(process.pid, 0)
            except ProcessLookupError:
                break
            except PermissionError:
                # Darwin can briefly report EPERM while a signalled group exits.
                if sys.platform != "darwin":
                    raise
            time.sleep(0.1)
        else:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=5)


def wait_ready(process, base, engine):
    failure = engine / "serve.failed"
    end = time.monotonic() + 360
    while time.monotonic() < end:
        if failure.is_file():
            raise RuntimeError(f"The model exited before readiness. Check {failure} and {engine / 'logs'}.")
        if process.poll() is not None:
            raise RuntimeError("The model launch command exited. Check launch.log.")
        with suppress(OSError, ValueError):
            health = get(base + "/health", timeout=2)
            if health.get("loaded") is True and health.get("max_context") == CONTEXT and health.get("model") == MODEL:
                return
        time.sleep(1)
    raise RuntimeError("The model did not report readiness. Check the engine logs.")


def check_status(command, process, timeout=None):
    status = process.wait(timeout=timeout)
    if status:
        raise subprocess.CalledProcessError(status, command)


def file_hash(path):
    return sha256(path.read_bytes()).hexdigest()


def input_fingerprint(args, gpu):
    paths = [REPO / "shared-weights.sh", HERE / "same_host.py", HERE / "run.py", HERE / "compare.py"]
    for _, source, _, extras in PROFILES:
        paths.extend(REPO / source / file for file in (*LAUNCH_FILES, *extras))
    files = {path.relative_to(REPO).as_posix(): file_hash(path) for path in paths}
    replay_hashes = [file_hash(path) for path in args.replay]
    replay_hash = replay_hashes if len(replay_hashes) > 1 else next(iter(replay_hashes), None)
    return {"schema": 1, **gpu, "context": CONTEXT, "drafting": args.drafting,
            "sources": files, "replay_sha256": replay_hash}


def save_manifest(workspace, manifest):
    temporary = workspace / f"{MANIFEST}.part"
    temporary.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    temporary.replace(workspace / MANIFEST)


@contextmanager
def measure_stage(workspace, manifest, attempt, stage):
    attempt["stage"] = stage
    save_manifest(workspace, manifest)
    started = time.monotonic()
    try:
        yield
    finally:
        attempt["seconds"][stage] = round(time.monotonic() - started, 3)
        save_manifest(workspace, manifest)


def run_profile(workspace, profile, source, port, extras, args, manifest, attempt):
    name = attempt["name"]
    engine = workspace / name
    drafting = attempt["drafting"]
    prepare = ["bash", "./prepare-cloud.sh", drafting]
    with measure_stage(workspace, manifest, attempt, "prepare"):
        engine.mkdir()
        for file in (*LAUNCH_FILES, *extras):
            shutil.copyfile(REPO / source / file, engine / file)
        shutil.copyfile(REPO / "shared-weights.sh", engine / "shared-weights.sh")
        print(f"Preparing {name}: {engine / 'prepare.log'}", flush=True)
        with (engine / "prepare.log").open("x") as log, process_group(prepare, engine, log) as process:
            check_status(prepare, process, timeout=36 * 60)

    start = ["./start-cloud.sh"]
    if profile == "seppia":
        start.append(str(port))
    start += [str(CONTEXT), drafting]
    base = f"http://127.0.0.1:{port}"
    result = workspace / f"{name}.jsonl"
    # Keep the process-group leader alive after the launcher backgrounds the model.
    command = ["bash", "-c", 'bash "$@" && exec sleep infinity', "rentgpu-benchmark", *start]
    with ExitStack() as model:
        with measure_stage(workspace, manifest, attempt, "readiness"):
            wait_gpu_idle(timeout=0)
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", port))
            log = model.enter_context((engine / "launch.log").open("x"))
            process = model.enter_context(process_group(command, engine, log))
            print(f"Waiting for {name} on {base}", flush=True)
            wait_ready(process, base, engine)
        bench = [sys.executable, str(HERE / "run.py"), attempt["label"], base, str(result),
                 "--engine", profile, "--context", str(CONTEXT), "--deep", "--timeout", "300"]
        if profile == "seppia":
            bench += ["--expect-drafter", "none" if drafting == "off" else drafting]
        for replay in args.replay:
            bench += ["--replay", str(replay)]
        with measure_stage(workspace, manifest, attempt, "benchmark"):
            with process_group(bench, engine) as measurement:
                check_status(bench, measurement)
            load_benchmark(result)
        with measure_stage(workspace, manifest, attempt, "gpu_idle"):
            model.close()
            wait_gpu_idle()


def benchmark_profiles(workspace, args, inputs):
    manifest_path = workspace / MANIFEST
    if args.resume:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if (not isinstance(manifest, dict) or not isinstance(manifest.get("profiles"), dict)
                or any(manifest.get(key) != value for key, value in inputs.items())):
            raise ValueError("Resume requires the same GPU, driver, source files, drafting mode and replay inputs.")
    else:
        manifest = {**inputs, "profiles": {}}
        save_manifest(workspace, manifest)

    results = []
    drafting = inputs["drafting"]
    runs = [(profile[0], profile, "dflash2" if drafting == "compare" else drafting) for profile in PROFILES]
    if drafting == "compare":
        profile, source, _, extras = PROFILES[1]
        runs.append(("seppia-off", (profile, source, 8100, extras), "off"))
    for label, (profile, source, port, extras), mode in runs:
        attempts = manifest["profiles"].setdefault(label, [])
        if not isinstance(attempts, list) or not all(isinstance(attempt, dict) for attempt in attempts):
            raise ValueError(f"Invalid benchmark history for {label}.")
        if attempts and attempts[-1].get("status") == "complete":
            last_name = label if len(attempts) == 1 else f"{label}-{len(attempts)}"
            previous = workspace / f"{last_name}.jsonl"
            try:
                valid = file_hash(previous) == attempts[-1].get("result_sha256")
            except OSError:
                valid = False
            if valid:
                print(f"Reusing completed {label} benchmark: {previous}", flush=True)
                results.append(previous)
                continue
            print(f"Previous {label} log changed or is unavailable. Starting another attempt.", flush=True)

        wait_gpu_idle(timeout=0)
        name = f"{label}-{len(attempts) + 1}" if attempts else label
        attempt = {"name": name, "label": label, "drafting": mode, "status": "running", "stage": "init", "seconds": {}}
        attempts.append(attempt)
        result = workspace / f"{name}.jsonl"
        try:
            run_profile(workspace, profile, source, port, extras, args, manifest, attempt)
            attempt["result_sha256"] = file_hash(result)
        except (KeyboardInterrupt, OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as error:
            attempt["status"] = "interrupted" if isinstance(error, KeyboardInterrupt) else "failed"
            attempt["error"] = type(error).__name__
            save_manifest(workspace, manifest)
            raise
        attempt["status"] = "complete"
        save_manifest(workspace, manifest)
        results.append(result)
    return results


def report(results, min_speedup):
    baseline, *variants = [load_benchmark(path) for path in results]
    failures = [compare(baseline, variant, min_speedup) for variant in variants]
    if len(variants) == 2:
        compare(*variants, target=None)
    return int(all(failures))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=Path("/workspace"))
    parser.add_argument("--resume", type=Path, help="Continue an existing rentgpu-ab-* run on the same host.")
    parser.add_argument("--drafting", choices=("dflash2", "off", "compare"), default="dflash2",
                        help="Compare adds a third run with Seppia drafting disabled.")
    parser.add_argument("--replay", type=Path, action="append", default=[], help="Replay file. Repeat to combine files in order.")
    parser.add_argument("--min-speedup", type=float, default=2)
    args = parser.parse_args()
    if not sys.platform.startswith("linux") or not math.isfinite(args.min_speedup) or args.min_speedup <= 0:
        parser.error("Use a dedicated Linux host and a positive speedup target.")
    try:
        args.replay = [path.resolve(strict=True) for path in args.replay]
        for replay in args.replay:
            load_replays(replay, CONTEXT)
        inputs = input_fingerprint(args, gpu_snapshot())
        wait_gpu_idle(timeout=0)
        workspace = (args.resume.resolve(strict=True) if args.resume else
                     Path(tempfile.mkdtemp(prefix="rentgpu-ab-", dir=args.workspace.resolve(strict=True))))
        print(f"Benchmark logs and temporary weights: {workspace}", flush=True)
        with (workspace / ".benchmark.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError("Another benchmark is running in this directory.") from None
            return report(benchmark_profiles(workspace, args, inputs), args.min_speedup)
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as error:
        parser.exit(1, f"{error}\n")
    except KeyboardInterrupt:
        parser.exit(130, "Benchmark interrupted. Model processes were stopped.\n")


if __name__ == "__main__":
    def interrupt(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    sys.exit(main())
