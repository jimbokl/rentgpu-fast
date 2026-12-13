"""Pin public input data, prompt and verifier. No weights or custom model code involved."""

import concurrent.futures
import gzip
import hashlib
import json
import os
import runpy
import shutil
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent
HF = "https://huggingface.co/datasets/rexion-ai/rosetta-datasets/resolve/e179131f5167b74a4806985eaa5335c98823d17c/"
GH = "https://raw.githubusercontent.com/HACKE-RC/rosetta/97eb35a57db41699d18c1ffc3a342d9f9d94a79e/"
FIXTURES = ROOT / "fixtures"


def install_fixtures():
    for name in ("fresh.jsonl", "local.jsonl", "purpose.jsonl", "purpose-key.json"):
        dst = ROOT / "data" / name
        if not dst.exists():
            shutil.copyfile(FIXTURES / name, dst)
    cache = ROOT / "data/oracle"
    cache.mkdir(exist_ok=True)
    packed = (FIXTURES / "oracle.json.gz").read_bytes()
    if (
        hashlib.sha256(packed).hexdigest()
        != "836dd2541b83cdbb7292ce51a749ce62d508c7aa5ca3d7932e3a666117eb89c8"
    ):
        raise ValueError("bad oracle fixture")
    for key, cases in json.loads(gzip.decompress(packed)).items():
        path = cache / (key + ".json")
        data = (json.dumps(cases, separators=(",", ":")) + "\n").encode()
        if not path.exists():
            path.write_bytes(data)
        elif path.read_bytes() != data:
            raise ValueError("cached oracle differs: " + key)


def fetch(item):
    key, sha = item
    p = ROOT / key
    if p.exists() and hashlib.sha256(p.read_bytes()).hexdigest() == sha:
        return
    url = HF + p.name if key.startswith("data/") else GH + key.removeprefix("tools/official/")
    r = requests.get(url, timeout=60)
    r.raise_for_status()
    if hashlib.sha256(r.content).hexdigest() != sha:
        raise ValueError("bad SHA256: " + key)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(r.content)
    print(key, "OK")


def holdout(tasks):
    """One task per source, excluding quick and all decode calibration prompts."""
    if len(tasks) < 382:
        raise ValueError("missing full RE corpus")
    seen = {t["cluster"] for t in tasks[:30] + [tasks[37], tasks[47]]}
    selected = []
    for task in tasks[30:382]:
        if task["cluster"] not in seen:
            selected.append(task)
            seen.add(task["cluster"])
            if len(selected) == 60:
                return selected
    raise ValueError("insufficient independent sources")


def main():
    os.chdir(ROOT)
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        list(pool.map(fetch, json.loads(Path("inputs.lock.json").read_text()).items()))
    Path("results").mkdir(exist_ok=True)
    install_fixtures()
    Path("data/coding-replay.json").write_bytes(Path("../benchmarks/coding-replay.json").read_bytes())
    import bench

    bench.make()
    manifest = Path("data/tasks.jsonl")
    fingerprint = hashlib.sha256(manifest.read_bytes()).hexdigest()
    print("tasks.jsonl", fingerprint)
    if fingerprint != "4c82829165947a84a8b7cfae05743c44d885334e6e5ec2ddc6cb34f7d65d5342":
        raise ValueError("task manifest changed; check the replay fixture and version the new cohort")
    tasks = bench.read(manifest)

    def subset(name, items):
        Path("data/" + name + ".jsonl").write_bytes("".join(map(bench.line, items)).encode())

    subset("smoke", tasks[:6])
    subset("quick", tasks[:30])
    subset("holdout", holdout(tasks))
    subset("think", [dict(t, max_tokens=4096) for t in tasks[:24]])
    subset("think65", [dict(t, max_tokens=66536, thinking_budget_tokens=65000) for t in tasks[:24]])
    subset("think65-smoke", [dict(t, max_tokens=66536, thinking_budget_tokens=65000) for t in tasks[:6]])
    subset("zero", [t for t in tasks if t["suite"] == "zerocontam"])
    subset("replay", tasks[-3:])
    original = runpy.run_path("../benchmarks/run.py")
    prompts = original["NOVEL"]
    speed = [
        dict(
            id=f"{k}-{rep}",
            suite="speed",
            cluster=k,
            opt="",
            messages=[dict(role="user", content=q)],
            max_tokens=512,
        )
        for rep in range(3)
        for k, q in prompts
    ]
    subset("speed", speed)
    context = []
    answers = {}
    for size in (64, 256, 512):
        for rep in range(2):
            marker = f"KEEP-{size * 79 + rep * 5321}-OK"
            tid = f"lookup-{size}-{rep}"
            prompt = original["recall_case"](size, marker)
            context.append(
                dict(
                    id=tid,
                    suite="recall",
                    cluster=tid,
                    opt="",
                    messages=[dict(role="user", content=prompt)],
                    max_tokens=48,
                )
            )
            answers[tid] = marker
    edit, expected = original["edit_case"]()
    for rep in range(2):
        tid = f"edit-long-{rep}"
        context.append(
            dict(
                id=tid,
                suite="edit-long",
                cluster="edit-long",
                opt="",
                messages=[dict(role="user", content=edit)],
                max_tokens=3600,
            )
        )
        answers[tid] = expected
    subset("context", context)
    Path("data/context-key.json").write_text(json.dumps(answers))


if __name__ == "__main__":
    main()
