"""Run a local PolyStrata binary on the same tokenized Qwen4 prompts as S4 (Linux)."""

import argparse
import json
import os
import re
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path

import bench
import qwen_decode as d
from prepare import holdout


@contextmanager
def process(args):
    with subprocess.Popen(
        args, text=True, encoding="utf-8", stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as p:
        try:
            yield p
        finally:
            p.stdin.close()
            try:
                p.wait(timeout=20)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()


def receive(proc):
    line = proc.stdout.readline()
    if not line or line.startswith("ERR"):
        raise RuntimeError(line.strip() or "Engine exited early")
    return line.rstrip()


def codec(proc, **fields):
    proc.stdin.write(bench.line(fields))
    proc.stdin.flush()
    return json.loads(receive(proc))


def generate(engine, prompt, limit):
    cmd = f"GEN {limit} temperature=0 " + ",".join(map(str, prompt)) + "\n"
    tokens = []
    first = None
    t = time.perf_counter()
    engine.stdin.write(cmd)
    engine.stdin.flush()
    while True:
        line = receive(engine)
        if line.startswith("T "):
            if len(tokens) >= limit:
                raise ValueError("too many generated tokens")
            if first is None:
                first = time.perf_counter() - t
            tokens.append(int(line.split()[1]))
        elif line.startswith("DONE "):
            elapsed = time.perf_counter() - t
            fields = line.split()
            break
    if len(fields) < 9:
        raise ValueError("truncated DONE record")
    if not tokens or len(tokens) != int(fields[1]) or len(prompt) != int(fields[2]):
        raise ValueError("protocol token count mismatch")
    if fields[5] not in ("stop", "length"):
        raise ValueError("incomplete generation")
    if not 0 <= int(fields[8]) <= len(prompt) or not 0 <= int(fields[6]) <= int(
        fields[7]
    ):
        raise ValueError("invalid cache or draft counters")
    usage = dict(
        prompt_tokens=len(prompt),
        completion_tokens=len(tokens),
        prompt_tokens_details=dict(cached_tokens=int(fields[8])),
    )
    timings = dict(
        prompt_ms=float(fields[3]),
        decode_ms=float(fields[4]),
        draft_n_accepted=int(fields[6]),
        draft_n=int(fields[7]),
    )
    return tokens, dict(
        seconds=elapsed,
        ttft=first,
        text_s=first,
        finish=fields[5],
        usage=usage,
        timings=timings,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("label")
    for name in ("engine", "model", "draft", "codec"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument(
        "--suite", choices=["quick", "holdout", "decode"], default="decode"
    )
    parser.add_argument("--context", type=int, default=16384)
    parser.add_argument("--repeats", type=int, default=2)
    args = parser.parse_args()
    if (
        not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", args.label)
        or not 1 <= args.repeats <= 20
    ):
        parser.error("invalid label or repeats")
    grade = args.suite != "decode"
    out = bench.OUT / (args.label + (".jsonl" if grade else ".decode.jsonl"))
    if out.exists():
        parser.error("use a new label")
    if grade:
        tasks = bench.read(bench.DATA / "tasks.jsonl")
        selected = holdout(tasks) if args.suite == "holdout" else tasks[:30]
        cases = [("RE", t) for t in selected]
    else:
        cases = list(d.prompts())
    if len(cases) != {"quick": 30, "holdout": 60, "decode": 8}[args.suite]:
        parser.error("missing RETEST inputs")
    model = args.model.resolve(strict=True)
    name = "strata-poly-qwen4-dflash2"
    engine_args = [
        args.engine.resolve(strict=True),
        "--serve",
        "--model",
        model,
        "--dflash2",
        args.draft.resolve(strict=True),
        "--kv",
        "q8_0",
        "--max-context",
        str(args.context),
        "--tail-skip",
        "0",
    ]
    os.umask(0o077)
    bench.OUT.mkdir(exist_ok=True)
    with process([args.codec.resolve(strict=True), model]) as tokenizer:
        inputs = [codec(tokenizer, messages=t["messages"]) for _, t in cases]
        need = max(len(p["ids"]) + t["max_tokens"] for (_, t), p in zip(cases, inputs))
        if need > args.context:
            parser.error(f"context must be at least {need}")
        with process(engine_args) as engine:
            while not receive(engine).startswith("READY "):
                pass
            with out.open("x", encoding="ascii") as f:
                for (group, task), p in zip(cases, inputs):
                    for i in [0] if grade else range(-1, args.repeats):
                        ids, stats = generate(engine, p["ids"], task["max_tokens"])
                        text = codec(tokenizer, ids=ids, prefix=p["prefix"])["text"]
                        h = d.digest(bench.line(task))
                        if grade:
                            row = dict(
                                id=task["id"],
                                model=name,
                                hash=h,
                                text=text,
                                workers=1,
                                thinking=False,
                                **stats,
                            )
                        else:
                            row = dict(
                                id=task["id"],
                                group=group,
                                iteration=i,
                                model=name,
                                task=h,
                                prompt=len(p["ids"]),
                                cached=stats["usage"]["prompt_tokens_details"][
                                    "cached_tokens"
                                ],
                                input_ids=d.digest(bench.line(p["ids"])),
                                answer=d.digest(text),
                                tokens=len(ids),
                                finish=stats["finish"],
                                elapsed=stats["seconds"],
                                first=stats["ttft"],
                                **stats["timings"],
                            )
                            if i < 0:
                                print("prime", bench.line(row).strip(), flush=True)
                                continue
                        f.write(bench.line(row))
                        f.flush()
                    print(task["id"], len(ids), stats["finish"], flush=True)
            engine.stdin.write("QUIT\n")
            engine.stdin.flush()
    if not grade:
        d.summary(bench.read(out), None)


if __name__ == "__main__":
    main()
