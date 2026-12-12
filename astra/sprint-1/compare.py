"""Run ASTRA's exact RU cases on a local Splash model. Never execute tool calls."""
import argparse
import hashlib
import http.client
import json
from pathlib import Path
import time
import uuid

HERE = Path(__file__).resolve().parent


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError("duplicate key")
    return dict(pairs)


def correct(case, choice):
    msg = choice["message"]
    calls = msg.get("tool_calls") or []
    if "expected_text" in case:
        return (not calls and choice["finish_reason"] == "stop" and
                (msg.get("content") or "").rstrip("\r\n") == case["expected_text"])
    if choice["finish_reason"] != "tool_calls" or len(calls) != 1:
        return False
    try:
        fn = calls[0]["function"]
        return {"name": fn["name"], "arguments": json.loads(fn["arguments"], object_pairs_hook=unique)} == case["expected_tool_call"]
    except (ValueError, KeyError, TypeError):
        return False


def measure(port, model, case, system, salt):
    body = dict(model=model, messages=[dict(role="system", content=system)] + case["messages"],
                temperature=0, seed=1729, max_tokens=case["max_tokens"], reasoning_effort="none",
                enable_thinking=False, cache_salt=salt)
    if "tools" in case:
        body.update(tools=case["tools"], tool_choice="auto")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=300)
    try:
        start = time.monotonic()
        conn.request("POST", "/v1/chat/completions", json.dumps(body, ensure_ascii=False).encode(),
                     {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"Local server returned HTTP {response.status}")
        result = json.load(response)
        elapsed = time.monotonic() - start
    finally:
        conn.close()
    choice = result["choices"][0]
    usage = result["usage"]
    return dict(correct=correct(case, choice), finish=choice["finish_reason"],
                input=usage["prompt_tokens"], cached=result["timings"]["cache_n"],
                output=usage["completion_tokens"], wall_s=round(elapsed, 3))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--model", default="qwen4-abliterated")
    parser.add_argument("--profiles", nargs="+", choices=["full","compact","focus","balanced"],
                        default=["full","focus"])
    parser.add_argument("--reverse", action="store_true")
    args = parser.parse_args()
    suite = (HERE.parent / "replay-ru.json").read_bytes()
    variants = args.profiles
    if args.reverse:
        variants.reverse()
    for variant in variants:
        system = (HERE / f"{variant}.md").read_text().strip()
        salt = uuid.uuid4().hex  # cold start per arm, preserve the prefix within it
        print(json.dumps(dict(profile=variant, model=args.model, seed=1729, temperature=0, thinking=False,
                              prompt_sha256=hashlib.sha256(system.encode()).hexdigest(),
                              replay_sha256=hashlib.sha256(suite).hexdigest())), flush=True)
        for i, case in enumerate(json.loads(suite), 1):
            row = measure(args.port, args.model, case, system, salt)
            print(json.dumps(dict(profile=variant, case=i, **row)), flush=True)


if __name__ == "__main__":
    main()
