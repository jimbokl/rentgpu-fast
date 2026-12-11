import argparse
from hashlib import sha256
import json
from pathlib import Path
import statistics
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

MODEL = "qwen4-35b-a3b-abliterated-q3-strata-1m"
MILLION_CONTEXT = 1048576
CONTEXTS = (32768, 65536, 131072, 204800, MILLION_CONTEXT)
DEEP_ROWS = 6733  # Same request as the historical 195,305-token Seppia run.
MIN_RECALL_TOKENS = {"recall-196k": 190000, "recall-1m": 980000}
SEED = 1729
NOVEL = [
    ("prose", "Напиши деловым русским языком самостоятельный текст на 700 слов о том, как организовать работу небольшой мастерской с недельным планированием. Приведи три конкретных примера и разберись с исключениями."),
    ("analysis", "Analyze in detail how a small team should decide between two queue policies for nightly media rendering. Derive time and utilization accounting with examples and assumptions, and explain the consequences of variable job size. Write at least 700 words."),
    ("new-code", "Write one complete Python module implementing an in-memory text indexing and query engine. Include several algorithms, helpful comments, a parser for conjunction and phrases, and a complete example. Use the standard library only. Write the code only, with at least 100 lines."),
]

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


http = build_opener(ProxyHandler({}), NoRedirect())


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def get(url, timeout=7):
    with http.open(url, timeout=timeout) as response:
        return json.load(response)

def request_body(messages, limit, extra=None):
    body = {
        "model": MODEL, "messages": messages, "max_tokens": limit, "temperature": 0, "seed": SEED,
        "enable_thinking": False, "reasoning_effort": "none",
        "stream": True, "stream_options": {"include_usage": True},
    }
    body.update(extra or {})
    return body


def stream(base, body, timeout=120):
    req = Request(base + "/v1/chat/completions", data=canonical(body),
                  headers={"Content-Type": "application/json"})
    first = None
    content = []
    reasoning_chars = 0
    calls = {}
    usage = {}
    finish = None
    done = False
    start = time.perf_counter()
    with http.open(req, timeout=timeout) as response:
        for line in response:
            if not line.startswith(b"data:"):
                continue
            value = line[5:].strip()
            if value == b"[DONE]":
                done = True
                break
            chunk = json.loads(value)
            if chunk.get("error"):
                raise RuntimeError("The engine returned an SSE error")
            if chunk.get("usage"):
                usage = chunk["usage"]
            for choice in chunk.get("choices", []):
                delta = choice.get("delta") or {}
                text = delta.get("content") or ""
                reasoning = delta.get("reasoning_content") or ""
                if text or reasoning or delta.get("tool_calls"):
                    if first is None:
                        first = time.perf_counter() - start
                content.append(text)
                reasoning_chars += len(reasoning)
                for part in delta.get("tool_calls") or []:
                    call = calls.setdefault(part["index"], {"name": "", "arguments": ""})
                    function = part.get("function") or {}
                    call["name"] += function.get("name") or ""
                    call["arguments"] += function.get("arguments") or ""
                finish = choice.get("finish_reason") or finish
    if not done or not finish:
        raise RuntimeError(f"Unfinished API stream: {finish=}, {done=}")
    return {"text":"".join(content),"tool_calls":list(calls.values()),"finish_reason":finish,
            "reasoning_chars":reasoning_chars,"sse_ttft_s":first,"wall_s":time.perf_counter()-start,"usage":usage}

def read_engine(base, is_strata):
    if is_strata:
        requests = get(base + "/metrics")["requests"]
        if not requests:
            return None
        row = requests[0]
        return {
            "generated":row["engine_generated"], "decode_s":row["decode_ms"]/1000,
            "prefill_s":row["prompt_ms"]/1000, "engine_ttft_s":row["first_engine_token_s"],
            "prompt_tokens":row["prompt_total"], "reused":row["reused"],
            "drafts_accepted":row.get("drafts_accepted"), "drafts_offered":row.get("drafts_offered"),
        }
    row = get(base + "/v1/stats").get("last_request")
    if not row:
        return None
    return {
        "generated":row["generated_tokens"], "decode_s":row["decode_s"],
        "prefill_s":row["prefill_s"], "engine_ttft_s":row["ttft_s"],
        "prompt_tokens":row["prompt_tokens"], "reused":row["reused_tokens"],
        "drafts_accepted":row["spec_accepted_tokens"], "spec_rounds":row["spec_rounds"],
    }

def user(prompt):
    return [{"role":"user","content":prompt}]

def prefix(count):
    return "\n".join(f"Record {i:06d}: source lane {i % 71:02d}; previous result {i * 371 % 129197:06d}; status normal." for i in range(count))

def edit_case():
    original = "def sum_inventory():\n" + "".join(
        f"    row_{i:03d} = {i * 2917 + 118}  # inventory count {i:03d}\n" for i in range(90)
    ) + "    return row_037\n"
    expected = original.replace("row_037 = 108047", "row_037 = 712345")
    fence=chr(96)*3
    prompt = prefix(850) + "\n\nReturn the full Python file below verbatim with only one change: set row_037 to 712345. Preserve the comments and every line. Output code only.\n" + fence + "python\n" + original + fence
    return prompt, expected

def recall_case(records, marker):
    return f"Keeper code is {marker}. Memorize it.\n" + prefix(records) + "\nRepeat the keeper code only."


def million_token_recall():
    rows = prefix(34500).splitlines()
    markers = ("KALIN-437-BRAVO", "NORD-892-DELTA", "RIVER-516-OMEGA")
    for index, position in enumerate((16, len(rows) // 2, len(rows) - 16), 1):
        rows[position] = f"Keeper code {index} is {markers[index - 1]}."
    rows.append("Return keeper codes 1, 2 and 3 in that order, separated by commas without spaces. Output only the codes.")
    return "\n".join(rows), ",".join(markers)

TOOLS = [{"type": "function", "function": {"name": "read",
          "description": "Read the requested fixture file.",
          "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}}]


def tool_history(value, times=1):
    items = user("Look up the value in the local fixture.")
    for i in range(times):
        ident = f"replay_{i}"
        items.extend([
            {"role":"assistant","content":None,"tool_calls":[{"id":ident,"type":"function",
             "function":{"name":"read","arguments":r'{"path":"fixture.txt"}'}}]},
            {"role":"tool","tool_call_id":ident,"content":value},
        ])
    return items


def exact(expected):
    expected = expected.rstrip("\r\n")
    def failure(output):
        if output["tool_calls"]:
            return "unexpected-tool-call"
        if output["finish_reason"] != "stop":
            return "unexpected-finish"
        text = output["text"].rstrip("\r\n")
        if text == expected:
            return None
        if not text.strip():
            return "empty-text"
        if text.strip() == expected.strip():
            return "surrounding-whitespace"
        first, _, rest = text.partition("\n")
        body, _, last = rest.rpartition("\n")
        if first.startswith("```") and last == "```" and body.rstrip("\r\n") == expected:
            return "markdown-fence"
        if expected.startswith(text):
            return "partial-text"
        if text.startswith(expected):
            return "extra-text"
        return "different-text"
    return sha256(expected.encode()).hexdigest(), failure


def unique_json_keys(pairs):
    value = dict(pairs)
    if len(pairs) != len(value):
        raise ValueError("Duplicate JSON key")
    return value


def tool_expectation(expected):
    arguments = canonical(expected["arguments"])

    def failure(output):
        calls = output["tool_calls"]
        if output["finish_reason"] != "tool_calls":
            return "unexpected-finish"
        if len(calls) != 1 or calls[0]["name"] != expected["name"]:
            return "unexpected-tool-call"
        try:
            actual = canonical(json.loads(calls[0]["arguments"], object_pairs_hook=unique_json_keys))
        except ValueError:
            return "invalid-tool-json"
        return None if actual == arguments else "different-tool-arguments"

    return "tool:" + sha256(canonical(expected)).hexdigest(), failure


def cases(rounds, deep, replays, context):
    yield "warmup", None, request_body(user("Reply with the exact string WARMUP-203 and nothing else."), 32), exact("WARMUP-203")
    for run in range(1, rounds + 1):
        for label, prompt in NOVEL:
            yield label, run, request_body(user(prompt), 512), None
    prompt, expected = edit_case()
    edit = request_body(user(prompt), 3600)
    yield "edit-cold", None, edit, exact(expected)
    yield "edit-warm", None, edit, exact(expected)
    tool_options = {"tools": TOOLS, "tool_choice": "auto"}
    prompt = "Call the read tool once for fixture.txt. Do not invent its contents."
    yield "tool-call", None, request_body(user(prompt), 128, tool_options), tool_expectation({"name": "read", "arguments": {"path": "fixture.txt"}})
    messages = tool_history("The exact fixture value is BB-CHECK-4821.")
    messages[0]["content"] = "Read fixture.txt and return its exact value only. If the tool already returned the value, answer using that result."
    yield "tool-result", None, request_body(messages, 128, tool_options), exact("BB-CHECK-4821")
    if deep and context == MILLION_CONTEXT:
        prompt, expected = million_token_recall()
        yield "recall-1m", None, request_body(user(prompt), 64), exact(expected)
    elif deep:
        marker = "KALIN-437-BRAVO"
        yield "recall-196k", None, request_body(user(recall_case(DEEP_ROWS, marker)), 32), exact(marker)
    for i, case in enumerate(replays, 1):
        options = {"tools": case["tools"], "tool_choice": "auto"} if "tools" in case else None
        check = exact(case["expected_text"]) if "expected_text" in case else tool_expectation(case["expected_tool_call"])
        yield "replay", i, request_body(case["messages"], case["max_tokens"], options), check

def load_replays(path, context):
    replay = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_json_keys)
    if not isinstance(replay, list) or not replay:
        raise ValueError("Replay must be a non-empty JSON array")
    for i, case in enumerate(replay, 1):
        required = {"messages", "max_tokens"}
        outcomes = {"expected_text", "expected_tool_call"}
        if (not isinstance(case, dict) or not required <= case.keys() or len(outcomes & case.keys()) != 1
                or case.keys() - (required | outcomes | {"tools"})):
            raise ValueError(f"Replay {i} needs messages, max_tokens and exactly one expected answer")
        messages, limit = case["messages"], case["max_tokens"]
        if not isinstance(messages, list) or not messages or not all(isinstance(item, dict) for item in messages):
            raise ValueError(f"Replay {i} needs a non-empty list of message objects")
        if type(limit) is not int or not 1 <= limit < context:
            raise ValueError(f"Replay {i} needs a positive output limit smaller than the context")
        names = set()
        if "tools" in case:
            tools = case["tools"]
            if not isinstance(tools, list) or not tools:
                raise ValueError(f"Replay {i} needs a non-empty tools list")
            for tool in tools:
                function = tool.get("function") if isinstance(tool, dict) and tool.get("type") == "function" else None
                name = function.get("name") if isinstance(function, dict) else None
                if not isinstance(name, str) or not name.strip() or name in names:
                    raise ValueError(f"Replay {i} needs uniquely named function tools")
                names.add(name)
        if "expected_text" in case:
            expected = case["expected_text"]
            if not isinstance(expected, str) or not expected.strip():
                raise ValueError(f"Replay {i} needs non-empty expected text")
        else:
            expected = case["expected_tool_call"]
            if (not isinstance(expected, dict) or set(expected) != {"name", "arguments"}
                    or not isinstance(expected["name"], str) or expected["name"] not in names
                    or not isinstance(expected["arguments"], dict)):
                raise ValueError(f"Replay {i} needs a declared expected tool name and an arguments object")
        canonical(case)
    return replay


def performance(rows):
    decode = sum(row["decode_s"] for row in rows)
    elapsed = sum(row["wall_s"] for row in rows)
    return {
        "decode_tps": sum(max(0, row["generated"] - 1) for row in rows) / decode if decode > 0 else None,
        "end_to_end_tps": sum(row["generated"] for row in rows) / elapsed if elapsed > 0 else None,
        "median_ttft_s": statistics.median(row["sse_ttft_s"] for row in rows),
        "median_prefill_s": statistics.median(row["prefill_s"] for row in rows),
    }


def execute(args, suite, engine, note):
    health = get(args.base + "/health")
    if health.get("loaded") is not True or health.get("max_context") != args.context or health.get("model") != MODEL:
        raise RuntimeError("The requested model and context are not ready")
    metadata = {}
    if engine == "seppia":
        status = get(args.base + "/v1/stats")
        metadata = {k: status.get(k) for k in ("kv", "prefill_chunk_tokens", "drafter", "gpu")}
        if args.expect_drafter and (metadata["drafter"] or {}).get("kind") != args.expect_drafter:
            raise RuntimeError(f"Seppia did not report the expected drafter ({args.expect_drafter})")
    elif not isinstance(get(args.base + "/metrics").get("requests"), list):
        raise RuntimeError("The Strata endpoint did not return request metrics")
    plan = [{"kind": label, "repeat": repeat, "input_sha256": sha256(canonical(body)).hexdigest(),
             "check": quality[0] if quality else None} for label, repeat, body, quality in suite]
    note({"kind": "settings", "schema": 2, "engine": engine, "context": args.context,
          "model": MODEL, "plan": plan, "engine_settings": metadata})

    rows = []
    for key, (_, _, body, quality) in zip(plan, suite):
        try:
            before = read_engine(args.base, engine == "strata")
            output = stream(args.base, body, timeout=args.timeout)
            data = read_engine(args.base, engine == "strata")
            if not data or data == before or data["generated"] <= 0 or output["sse_ttft_s"] is None:
                raise RuntimeError("No new generation metrics. Check for competing requests and retry.")
        except (OSError, RuntimeError, ValueError, KeyError) as error:
            note({"kind": "error", "case": key, "error": type(error).__name__})
            raise RuntimeError(f"Request {key['kind']} failed ({error}).") from None
        failure = quality[1](output) if quality else None
        minimum = MIN_RECALL_TOKENS.get(key["kind"])
        if minimum is not None and not minimum <= data["prompt_tokens"] <= args.context - body["max_tokens"]:
            failure = "prompt-length-out-of-range"
        row = {**key, **data, "correct": failure is None if quality else None, "finish": output["finish_reason"],
               "sse_ttft_s": output["sse_ttft_s"], "wall_s": output["wall_s"],
               "usage_completion": output["usage"].get("completion_tokens"), "requested_output_tokens": body["max_tokens"]}
        if failure is not None:
            row.update(quality_failure=failure, text_chars=len(output["text"]),
                       reasoning_chars=output["reasoning_chars"], tool_calls=len(output["tool_calls"]))
        note(row)
        rows.append(row)

    if args.guard:
        body = request_body(tool_history("Fixture unchanged. Value is 4821.", 4), 128, {"tools": TOOLS, "tool_choice": "auto"})
        output = stream(args.base, body, timeout=15)
        passed = output["finish_reason"] == "stop" and not output["tool_calls"] and "unchanged results" in output["text"]
        note({"kind": "tool-loop", "correct": passed})
        if not passed:
            raise RuntimeError("Seppia did not stop the repeated calls")
    speed = [row for row in rows if row["kind"] in {name for name, _ in NOVEL}]
    note({"kind": "summary", "requests": len(rows), **performance(speed)})


def main():
    parser = argparse.ArgumentParser(description="Benchmark a running Qwen4 instance over its loopback API.")
    parser.add_argument("profile")
    parser.add_argument("base")
    parser.add_argument("log", type=Path)
    parser.add_argument("--engine", choices=("strata", "seppia"))
    parser.add_argument("--expect-drafter", choices=("dflash2", "none"), help="Verify the active Seppia drafter before measuring.")
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--context", type=int, choices=CONTEXTS, default=204800)
    parser.add_argument("--timeout", type=int, default=120)
    parser.add_argument("--deep", action="store_true")
    parser.add_argument("--guard", action="store_true", help="Also test Seppia's repeated-tool-call guard.")
    parser.add_argument("--replay", type=Path, action="append", default=[], help="Local JSON cases with expected text or tool calls. Repeat to combine files.")
    args = parser.parse_args()
    engine = args.engine or ("strata" if args.profile == "strata" else "seppia")
    endpoint = urlsplit(args.base)
    if (endpoint.scheme != "http" or endpoint.hostname not in {"127.0.0.1", "::1", "localhost"}
            or endpoint.username or endpoint.query or endpoint.fragment or endpoint.path not in ("", "/")):
        parser.error("Use a loopback API base without a path, for example http://127.0.0.1:18098")
    args.base = args.base.rstrip("/")
    if args.rounds < 1 or args.timeout < 1 or (args.deep and args.context not in (204800, MILLION_CONTEXT)):
        parser.error("Use positive rounds and timeout. --deep requires context 204800 or 1048576.")
    if args.context == MILLION_CONTEXT and engine != "strata":
        parser.error("The 1M RentGPU Fast profile requires Strata.")
    if args.guard and engine != "seppia":
        parser.error("--guard is specific to Seppia")
    if args.expect_drafter and engine != "seppia":
        parser.error("--expect-drafter is specific to Seppia")
    try:
        replays = [case for path in args.replay for case in load_replays(path, args.context)]
        suite = list(cases(args.rounds, args.deep, replays, args.context))
        with args.log.open("x", encoding="utf-8") as log:
            def note(row):
                line = json.dumps({**row, "profile": args.profile}, ensure_ascii=False)
                print(line, file=log, flush=True)
                print(line, flush=True)
            execute(args, suite, engine, note)
    except (OSError, ValueError, RuntimeError, KeyError) as error:
        parser.exit(1, f"{error}\n")

if __name__=="__main__":
    main()
