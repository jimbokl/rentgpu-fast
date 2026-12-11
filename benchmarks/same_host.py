"""Compare Strata and Seppia sequentially on an already rented Linux RTX 4090."""

import argparse
from contextlib import contextmanager, suppress
import csv
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

from run import MODEL, get


HERE = Path(__file__).resolve().parent
REPO = HERE.parent
CONTEXT = 204800
PROFILES = (
    ("strata", "strata", 8098, ("profile.json",)),
    ("seppia", "cloud", 8099, ("range-download.py", "shard-sizes.txt", "runtime.sha256")),
)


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


def wait_ready(process, base):
    end = time.monotonic() + 360
    while time.monotonic() < end:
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


def run_profile(workspace, profile, source, port, extras, args):
    engine = workspace / profile
    engine.mkdir()
    files = ("setup-cloud.sh", "prepare-cloud.sh", "start-cloud.sh", *extras)
    for file in files:
        shutil.copyfile(REPO / source / file, engine / file)
    shutil.copyfile(REPO / "shared-weights.sh", engine / "shared-weights.sh")
    print(f"Preparing {profile}: {engine / 'prepare.log'}", flush=True)
    prepare = ["bash", "./prepare-cloud.sh", args.drafting]
    with (engine / "prepare.log").open("x") as log, process_group(prepare, engine, log) as process:
        check_status(prepare, process, timeout=36 * 60)

    wait_gpu_idle(timeout=0)
    start = ["./start-cloud.sh"]
    if profile == "seppia":
        start.append(str(port))
    start += [str(CONTEXT), args.drafting]
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", port))
    base = f"http://127.0.0.1:{port}"
    # Keep the process-group leader alive after the launcher backgrounds the model.
    command = ["bash", "-c", 'bash "$@" && exec sleep infinity', "rentgpu-benchmark", *start]
    with (engine / "launch.log").open("x") as log, process_group(command, engine, log) as process:
        print(f"Waiting for {profile} on {base}", flush=True)
        wait_ready(process, base)
        bench = [sys.executable, str(HERE / "run.py"), profile, base, str(workspace / f"{profile}.jsonl"),
                 "--context", str(CONTEXT), "--deep", "--timeout", "300"]
        if args.replay:
            bench += ["--replay", str(args.replay)]
        subprocess.run(bench, cwd=engine, check=True)
    wait_gpu_idle()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=Path("/workspace"))
    parser.add_argument("--drafting", choices=("dflash2", "off"), default="dflash2")
    parser.add_argument("--replay", type=Path)
    parser.add_argument("--min-speedup", type=float, default=2)
    args = parser.parse_args()
    if not sys.platform.startswith("linux") or args.min_speedup <= 0:
        parser.error("Use a dedicated Linux host and a positive speedup target.")
    try:
        if args.replay:
            args.replay = args.replay.resolve(strict=True)
        gpu = gpu_snapshot()
        wait_gpu_idle(timeout=0)
        workspace = Path(tempfile.mkdtemp(prefix="rentgpu-ab-", dir=args.workspace.resolve(strict=True)))
        print(f"Benchmark logs and temporary weights: {workspace}", flush=True)
        (workspace / "host.json").write_text(json.dumps({**gpu, "context": CONTEXT, "drafting": args.drafting}) + "\n")
        for profile in PROFILES:
            run_profile(workspace, *profile, args)
        compare = [sys.executable, str(HERE / "compare.py"), str(workspace / "strata.jsonl"),
                   str(workspace / "seppia.jsonl"), "--min-speedup", str(args.min_speedup)]
        return subprocess.run(compare, check=False).returncode
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"{error}\n")
    except KeyboardInterrupt:
        parser.exit(130, "Benchmark interrupted. Model processes were stopped.\n")


if __name__ == "__main__":
    def interrupt(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    sys.exit(main())
