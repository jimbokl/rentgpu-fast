"""Replay bursts on a local S4 server. No user prompts, tool execution or external APIs."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import statistics
import threading
import time
import urllib.request

# Each burst starts with one stream. Clients join once it has actually begun decoding.
PROFILES = {
    "solo": ["code"],
    "short": ["ack"] * 5,
    "mixed": ["code", "ack", "tool", "ack", "ack"],
    "pair": ["think", "code", "ack", "tool", "ack"],
    "busy": ["medium"] * 5,
}


def digest(data):
    return sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def task(model, slot, kind, lines):
    text = {
        "code": "Write a complete Python module with 100 distinct named arithmetic functions "
        "and a docstring and example for each. Start with code, no introduction.",
        "think": "Explain the correctness of merge sort in detail and write the full implementation "
        "with 20 test cases and a thorough commentary. Reason about every step.",
        "medium": "Write 50 individual test functions for a Python list, with descriptive names.",
        "ack": f"Reply only with the text READY-{slot}, without quotes.",
        "tool": "Call get_count once with section set to 'blue'. Do not add a message.",
    }[kind]
    prefix = f"Worker {slot}. Reference catalog follows. Ignore unless asked about a record.\n"
    prefix += "".join(f"Item {i:04d} in group blue has value {i * 13 + slot}.\n" for i in range(lines))
    body = dict(
        model=model,
        messages=[dict(role="system", content=prefix), dict(role="user", content=text)],
        temperature=0,
        stream=True,
        stream_options={"include_usage": True},
        max_tokens=512 if kind == "medium" else 2048,
        chat_template_kwargs={"enable_thinking": kind == "think"},
    )
    if kind == "think":
        body.update(enable_thinking=True, thinking_budget_tokens=512)
    if kind == "tool":
        body["tools"] = [
            dict(
                type="function",
                function=dict(
                    name="get_count",
                    description="Read the section count.",
                    parameters={
                        "type": "object",
                        "properties": {"section": {"type": "string"}},
                        "required": ["section"],
                    },
                ),
            )
        ]
    return body


def stream(url, body, start, signal=None, *, warm=False):
    req = urllib.request.Request(
        url + "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"}
    )
    t = time.perf_counter()
    first = finish = usage = uid = None
    content, reasoning, calls = [], [], {}
    with urllib.request.urlopen(req, timeout=180) as resp:
        for line in resp:
            if not line.startswith(b"data:"):
                continue
            if line[5:].strip() == b"[DONE]":
                break
            event = json.loads(line[5:])
            if "error" in event:
                raise RuntimeError(event["error"])
            uid = uid or event.get("id")
            usage = event.get("usage") or usage
            for choice in event.get("choices", []):
                delta = choice.get("delta") or {}
                s = delta.get("content") or ""
                r = delta.get("reasoning_content") or delta.get("reasoning") or ""
                if first is None and (s or r or delta.get("tool_calls")):
                    first = time.perf_counter() - t
                    if signal:
                        signal.set()
                content.append(s)
                reasoning.append(r)
                for call in delta.get("tool_calls", []):
                    fields = calls.setdefault(call["index"], ["", ""])
                    fn = call.get("function") or {}
                    fields[0] += fn.get("name") or ""
                    fields[1] += fn.get("arguments") or ""
                finish = choice.get("finish_reason") or finish
        else:
            raise RuntimeError("missing SSE terminator")
    if (not first and not warm) or not usage or not uid or finish not in ("stop", "length", "tool_calls"):
        raise RuntimeError(f"incomplete stream {uid} {usage} {finish}")
    output = ["".join(content), "".join(reasoning), calls]
    return dict(
        uid=uid,
        task=digest(body),
        output=digest(output),
        tokens=usage["completion_tokens"],
        prompt=usage["prompt_tokens"],
        cached=usage["prompt_tokens_details"]["cached_tokens"],
        finish=finish,
        first=first,
        seconds=time.perf_counter() - t,
        offset=t - start,
    )


def burst(url, model, name, lines):
    kinds = PROFILES[name]
    bodies = [task(model, i, k, lines) for i, k in enumerate(kinds)]
    for body in bodies:
        stream(url, dict(body, max_tokens=2), time.perf_counter(), warm=True)
    started = threading.Event()
    with ThreadPoolExecutor(len(kinds)) as pool:
        start = time.perf_counter()
        jobs = [pool.submit(stream, url, bodies[0], start, started)]
        if not started.wait(30):
            jobs[0].result()
            raise RuntimeError("leading request did not start")
        for body in bodies[1:]:
            time.sleep(0.025)
            jobs.append(pool.submit(stream, url, body, start))
        rows = [job.result() for job in jobs]
    for i, (row, kind) in enumerate(zip(rows, kinds)):
        row.update(group=name, slot=i, kind=kind)
        if row["cached"] != row["prompt"]:
            raise RuntimeError(f"{name}/{i}: prompt was not fully warmed")
        if kind == "tool" and row["finish"] != "tool_calls":
            raise RuntimeError("tool call missing")
        if kind in ("code", "medium", "think") and row["tokens"] < 256:
            raise RuntimeError("leading workload too short")
    return rows


def annotate(rows, log):
    meta = {}
    for line in log.splitlines():
        if not line.startswith(("yield id=", "token_check id=", "chat id=")):
            continue
        data = dict(re.findall(r"(\w+)=(\S+)", line))
        meta.setdefault(data["id"], {}).update(data)
    for row in rows:
        rec = meta[row["uid"]]
        if int(rec["tokens"]) != row["tokens"] or int(rec["completion"]) != row["tokens"]:
            raise ValueError(f"{row['uid']}: token count mismatch")
        row.update(
            switches=int(rec.get("switch", 0)), token_digest=rec["digest"], queued=float(rec["queued_s"])
        )


def validate(rows):
    if not rows:
        raise ValueError("empty trial")
    if len(set(r["uid"] for r in rows)) != len(rows):
        raise ValueError("repeated request id")
    expected = [
        (group, i, k)
        for group in dict.fromkeys(r["group"] for r in rows)
        for i, k in enumerate(PROFILES[group])
    ]
    if [(r["group"], r["slot"], r["kind"]) for r in rows] != expected:
        raise ValueError("missing or duplicate slots")
    for r in rows:
        if not (
            0 < r["first"] <= r["seconds"] < math.inf
            and r["tokens"] > 0
            and r["cached"] == r["prompt"] > 0
            and 0 <= r["offset"] < math.inf
            and 0 <= r["queued"] <= r["first"] + 0.01
            and r["switches"] >= 0
            and r["finish"] in ("stop", "tool_calls", "length")
            and all(re.fullmatch("[0-9a-f]{64}", r[k]) for k in ("task", "output"))
            and re.fullmatch("[0-9a-f]{16}", r["token_digest"])
        ):
            raise ValueError("bad timing, cache or token digest")
        if r["group"] == "solo" and r["switches"]:
            raise ValueError("unexpected switch without contention")


def compare(a, b):
    validate(a)
    validate(b)
    keys = ("group", "slot", "task", "prompt", "tokens", "finish", "output", "token_digest")

    def signature(rows):
        return [tuple(row[k] for k in keys) for row in rows]

    if signature(a) != signature(b):
        raise ValueError("input, token sequence or response changed")


def report(rows):
    validate(rows)
    for group in dict.fromkeys(r["group"] for r in rows):
        items = [r for r in rows if r["group"] == group]
        wall = max(r["seconds"] + r["offset"] for r in items)
        other = items[1:] or items
        med = statistics.median(r["first"] for r in other)
        print(
            f"{group:7} wall {wall:7.3f}s  TTFT followers p50 {med:6.3f}s "
            f"max {max(r['first'] for r in other):6.3f}s  "
            f"{sum(r['tokens'] for r in items) / wall:6.1f} tok/s  "
            f"switches {sum(r['switches'] for r in items)}",
            flush=True,
        )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("output", type=Path)
    p.add_argument("--port", type=int, default=18098)
    p.add_argument("--log", type=Path, help="server.log with RENGINE_QUEUE_DIGEST=1")
    p.add_argument("--lines", type=int, default=640)
    p.add_argument("--groups", choices=PROFILES, nargs="+", default=list(PROFILES))
    p.add_argument("--compare", type=Path)
    p.add_argument("--require-switch", action="store_true")
    args = p.parse_args()
    if args.output.exists():
        rows = json.loads(args.output.read_text())
    else:
        if not args.log or not args.log.is_file() or not 0 <= args.lines <= 2400:
            p.error("provide a readable --log and 0..2400 catalog lines")
        url = f"http://127.0.0.1:{args.port}"
        with urllib.request.urlopen(url + "/health", timeout=5) as response:
            state = json.load(response)
        if state["running"] or state["waiting"] or not state["loaded"]:
            raise RuntimeError("use an idle test instance")
        rows = []
        for name in args.groups:
            batch = burst(url, state["model"], name, args.lines)
            for attempt in range(50):
                try:
                    annotate(batch, args.log.read_text())
                    break
                except KeyError:
                    if attempt == 49:
                        raise RuntimeError("missing server metrics, check RENGINE_QUEUE_DIGEST=1")
                    time.sleep(0.05)
            print("finished", name, flush=True)
            rows.extend(batch)
        validate(rows)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("x", encoding="utf-8") as f:
            json.dump(rows, f, indent=2)
            f.write("\n")
    report(rows)
    if args.require_switch and not any(r["switches"] for r in rows):
        p.error("no actual preemption")
    if args.compare:
        compare(json.loads(args.compare.read_text()), rows)
        print("matched request, output and token digests for", len(rows), "streams")


if __name__ == "__main__":
    main()
