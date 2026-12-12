"""Run local, read-only paired replays with the same observer as the Pi extension."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sprint-1"))
from compare import measure  # same grader, wire format, seed and limits as sprint 1


def observe(messages):
    # Pass only the input messages. The extension cannot see the answer key.
    code = """
    import {readFileSync} from "node:fs";
    import {withObservations} from "./.pi/extensions/astra.ts";
    console.log(JSON.stringify(JSON.parse(readFileSync(0,"utf8")).map(withObservations)));
    """
    return json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", code],
        input=json.dumps(messages).encode(), cwd=ROOT))


def verify(system):
    """Rebuild the four published input sets and summarize the saved verdicts."""
    path = ROOT / "sprint-2/results.jsonl"
    records = [json.loads(line) for line in path.read_text().splitlines()]
    for name in ("replay-ru.json", "sprint-2/extra.json"):
        suite = (ROOT / name).read_bytes()
        original = [case["messages"] for case in json.loads(suite)]
        enriched = observe(original)
        ids = [i+1 for i in range(len(original)) if original[i] != enriched[i]]
        if name.endswith("extra.json"):
            ids = list(range(1, len(original)+1))
        arms = set()
        for _ in range(2):
            head = records.pop(0)
            arm = head["profile"]
            if (arm in arms or arm not in ("focus", "observed") or head["cases"] != ids or
                    head["prompt_sha256"] != sha256(system.encode()).hexdigest() or
                    head["replay_sha256"] != sha256(suite).hexdigest() or head["thinking"] or
                    head["model"] != "qwen4-abliterated" or head["seed"] != 1729 or head["temperature"] != 0):
                raise ValueError(f"{name}: incompatible inputs")
            arms.add(arm)
            if arm == "observed" and head["messages_sha256"] != sha256(json.dumps(enriched, sort_keys=True).encode()).hexdigest():
                raise ValueError("The extension now produces different messages")
            rows, records = records[:len(ids)], records[len(ids):]
            if [r["case"] for r in rows] != ids or any(
                    r["profile"] != arm or type(r["correct"]) is not bool or
                    not 0 <= r["cached"] <= r["input"] or r["wall_s"] <= 0 for r in rows):
                raise ValueError("Invalid run")
            ok = [r["case"] for r in rows if r["correct"]]
            elapsed = sum(r["wall_s"] for r in rows)
            tokens = sum(r["input"] for r in rows)
            print(f"{name} {arm}: {len(ok)}/{len(rows)} {ok} | {elapsed:.3f}s | {tokens} input")
    if records:
        raise ValueError("Unexpected trailing records")


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--port", type=int)
    mode.add_argument("--verify", action="store_true", help="Verify saved runs without an inference server")
    parser.add_argument("--model", default="qwen4-abliterated")
    parser.add_argument("--arms", nargs="+", choices=("focus", "observed"), default=["focus", "observed"])
    parser.add_argument("--extra", action="store_true", help="Run the independent examples instead")
    parser.add_argument("--changed-only", action="store_true", help="Skip byte-identical inputs in both arms")
    args = parser.parse_args()
    system = (ROOT / "sprint-1/focus.md").read_text().strip()
    if args.verify:
        return verify(system)
    suite = (ROOT / ("sprint-2/extra.json" if args.extra else "replay-ru.json")).read_bytes()
    cases = json.loads(suite)
    original = [case["messages"] for case in cases]
    enriched = observe(original)
    selected = [i for i in range(len(cases)) if not args.changed_only or original[i] != enriched[i]]
    for arm in args.arms:
        inputs = original if arm == "focus" else enriched
        salt = uuid.uuid4().hex
        header = dict(profile=arm, model=args.model, seed=1729, temperature=0, thinking=False,
                      prompt_sha256=sha256(system.encode()).hexdigest(),
                      replay_sha256=sha256(suite).hexdigest(), cases=[i+1 for i in selected])
        if arm == "observed":
            header["messages_sha256"] = sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()
        print(json.dumps(header), flush=True)
        for i in selected:
            row = measure(args.port, args.model, dict(cases[i], messages=inputs[i]), system, salt)
            print(json.dumps(dict(profile=arm, case=i+1, **row)), flush=True)


if __name__ == "__main__":
    main()
