"""Scoring runs in Linux only. Generated code is NEVER executed on the host."""

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from bench import DATA, OUT, SEED, line, read, read_log

sys.path.insert(0, str(Path(__file__).resolve().parent / "tools/official"))
from train.task_io import row_to_task_spec
from verifier.ast_audit import check_forbidden
from verifier.harness import (
    COMMON_C_HEADERS,
    OUTCOME_OK,
    CaseOutput,
    compile_and_run_single,
)
from verifier.reward import RewardConfig, _build_eval_inputs, score_candidate
from verifier.sandbox import (
    cleanup_workdir,
    make_workdir,
    run_sandboxed,
    run_sandboxed_compile,
)
from verifier.signatures import extract_c_code


def oracle(row, spec, cfg):
    """Cache only normally returning reference cases. No pickles or model input."""
    digest = hashlib.sha256(line([row, SEED, "rosetta-97eb35a-32+32-v1"]).encode()).hexdigest()
    folder = DATA / "oracle"
    folder.mkdir(exist_ok=True)
    path = folder / (digest + ".json")
    if not path.exists():
        inputs, n = _build_eval_inputs(spec, SEED, cfg, split="eval")

        def verify(batch):
            run = compile_and_run_single(spec.ref_code, spec.signature, batch, extra_deps=spec.extra_deps)
            if not run.compiled or run.outputs is None:
                raise RuntimeError(spec.task_id + " oracle failure " + run.compile_error)
            return [(b, o) for b, o in zip(batch, run.outputs) if o.outcome == OUTCOME_OK]

        pairs = verify(inputs[:n])
        if not pairs:
            # A timeout of a single batch can mask valid inputs. Retry in smaller groups.
            for pos in range(0, n, 8):
                pairs.extend(verify(inputs[pos : min(pos + 8, n)]))
        payload = [
            [b.hex(), o.signal_or_code, o.ret_is_float, o.ret_bits, [(k, v.hex()) for k, v in o.out_buffers]]
            for b, o in pairs
        ]
        tmp = path.with_suffix("." + str(os.getpid()) + ".tmp")
        tmp.write_bytes(line(payload).encode())
        os.replace(tmp, path)
    raw = path.read_bytes()
    inputs = []
    outputs = []
    for data, signal, is_float, bits, bufs in json.loads(raw):
        inputs.append(bytes.fromhex(data))
        outputs.append(
            CaseOutput(OUTCOME_OK, signal, is_float, bits, [(k, bytes.fromhex(v)) for k, v in bufs])
        )
    return (inputs, len(inputs), outputs), hashlib.sha256(raw).hexdigest()


def unit(row, code):
    if not re.search(r"\bassert\s*\(", row.get("shipped_test", "")) or "func0" not in row["shipped_test"]:
        return None
    d = make_workdir()
    try:
        # Only the supplied test driver determines the expected results.
        src = (
            COMMON_C_HEADERS
            + "\n#include <assert.h>\n"
            + row["extra_deps"]
            + "\n"
            + code
            + "\n"
            + row["shipped_test"]
        )
        (d / "case.c").write_text(src)
        cc = run_sandboxed_compile(["clang", "-O0", "-w", "-fwrapv", "case.c", "-lm", "-o", "case"], d)
        if cc.returncode:
            return "compile"
        e = run_sandboxed(["/work/case"], d, timeout_s=2, memory_max="256M")
        return "timeout" if e.timed_out else ("pass" if e.returncode == 0 else "failed")
    finally:
        cleanup_workdir(d)


def score(item):
    task, row, resp, probe = item
    res = dict(
        id=task["id"], suite=task["suite"], cluster=task["cluster"], opt=task["opt"], hash=resp["hash"]
    )
    if task["suite"] == "purpose":
        expected = json.loads((DATA / "purpose-key.json").read_bytes())[task["id"]]
        answer = resp["text"].strip().upper()
        match = answer == expected and resp["finish"] == "stop"
        return dict(
            res,
            passed=match,
            stage="pass" if match else "different" if re.fullmatch("[A-X]", answer) else "format",
            unit=None,
            compiled=None,
        )
    if task["suite"] in ("rentgpu", "recall", "edit-long"):
        if task["suite"] == "rentgpu":
            expected = json.loads((DATA / "coding-replay.json").read_bytes())[int(task["id"][4:]) - 1][
                "expected_text"
            ]
        else:
            expected = json.loads((DATA / "context-key.json").read_bytes())[task["id"]]
        out = resp["text"].rstrip("\r\n")
        exact = resp["finish"] == "stop" and out == expected.rstrip("\r\n")
        return dict(res, passed=exact, stage="pass" if exact else "different", unit=None, compiled=None)
    code = extract_c_code(resp["text"], target_name="func0")
    reason = check_forbidden(code, row["ghidra_pseudo"], max_len_ratio=3.0)
    if not reason and re.search(r"(?m)^\s*#\s*(?:undef|define)\s+(?:assert|NDEBUG)\b|\bmain\s*\(", code):
        reason = "test interference"
    res.update(compiled=False, passed=False, unit=None, valid=0, matched=0)
    if reason:
        return dict(res, stage="format" if reason == "empty_code" else "rejected", diagnostic=reason)
    if not probe:
        res["unit"] = unit(row, code)
    spec = row_to_task_spec(row)
    if spec is None:
        return dict(res, stage="unsupported")
    cfg = RewardConfig(n_fuzz_inputs=32, n_fresh_inputs=32)
    frozen = None
    if not probe:
        frozen, res["oracle"] = oracle(row, spec, cfg)
    result = score_candidate(
        code,
        spec,
        step_seed=SEED,
        cfg=cfg,
        split="cegar_probe" if probe else "eval",
        is_raw_code=True,
        precomputed_ref=frozen,
    )
    if (
        result.compile_error.startswith(("REF_ERROR", "driver compile failed"))
        or "bwrap:" in result.compile_error
    ):
        raise RuntimeError(f"{task['id']} infrastructure error: {result.compile_error}")
    valid = result.n_valid_ref_cases
    passed = bool(result.compiled and valid and result.all_match and not result.n_cand_timeouts)
    stage = (
        "pass"
        if passed
        else "compile"
        if not result.compiled
        else "no-ref"
        if not valid
        else "timeout"
        if result.n_cand_timeouts
        else "mismatch"
    )
    return dict(
        res,
        stage=stage,
        compiled=result.compiled,
        passed=passed,
        valid=valid,
        matched=result.n_matched_cases,
        digests=result.ref_distinct_digests,
        artifacts=result.cand_ghidra_artifacts,
        diagnostic=(result.counterexample_desc or result.compile_error)[:1100],
    )


def main():
    p = argparse.ArgumentParser()
    p.add_argument("run", help="stem of the JSONL file in results, or reference")
    p.add_argument("--tasks", default="data/tasks.jsonl")
    p.add_argument("--answers", type=Path)
    p.add_argument("--workers", type=int, default=3)
    p.add_argument("--probe", action="store_true", help="separate repair probes, never include eval inputs")
    p.add_argument("--out", type=Path)
    args = p.parse_args()
    if not sys.platform.startswith("linux") or not all(shutil.which(x) for x in ("bwrap", "clang")):
        sys.exit("Linux with bubblewrap and clang is required")
    d = make_workdir()
    try:
        test = run_sandboxed(["/usr/bin/true"], d)
        if test.returncode:
            raise RuntimeError("bubblewrap unavailable: " + test.stderr.decode())
    finally:
        cleanup_workdir(d)
    tasks = {t["id"]: t for t in read(Path(args.tasks))}
    if not tasks:
        sys.exit("missing task file")
    rows = {
        r["task_id"]: r for path in [*DATA.glob("eval_*.jsonl"), DATA / "fresh.jsonl"] for r in read(path)
    }
    dest = args.out or OUT / (args.run + (".probe" if args.probe else ".grades") + ".jsonl")
    stored = read_log(dest)
    existing = {g["id"]: g for g in stored}
    if len(existing) != len(stored):
        sys.exit("duplicate grade")
    if args.run == "reference":
        answers = [
            dict(id=k, text=rows[k]["ref_code"], hash=hashlib.sha256(line(t).encode()).hexdigest())
            for k, t in tasks.items()
            if k in rows
        ]
    else:
        answers = read(args.answers or OUT / (args.run + ".jsonl"))
    if not answers:
        sys.exit("no completed responses")
    if len(answers) != len({a["id"] for a in answers}):
        sys.exit("duplicate ID")
    work = []
    for a in answers:
        k = a["id"]
        t = tasks[k]
        if a["hash"] != hashlib.sha256(line(t).encode()).hexdigest():
            raise ValueError("prompt mismatch " + k)
        if k not in existing:
            work.append((t, rows.get(k), a, args.probe))
        elif (
            existing[k]["hash"] != a["hash"]
            or existing[k].get("answer_hash") != hashlib.sha256(a["text"].encode()).hexdigest()
            or existing[k].get("protocol") != "fixed-v1"
        ):
            sys.exit("stale grade " + k)
    with ProcessPoolExecutor(args.workers) as pool, dest.open("a", encoding="ascii") as out:
        for i, (job, g) in enumerate(zip(work, pool.map(score, work)), 1):
            g["answer_hash"] = hashlib.sha256(job[2]["text"].encode()).hexdigest()
            g["protocol"] = "fixed-v1"
            out.write(line(g))
            out.flush()
            if i % 10 == 0 or i == len(work):
                print(i, len(work), g["id"], g["stage"], g["valid"] if "valid" in g else "", flush=True)


if __name__ == "__main__":
    main()
