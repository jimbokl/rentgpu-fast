import argparse
import ast
import json
from pathlib import Path
import statistics
import time
from urllib.request import Request, urlopen

MODEL = "qwen4-35b-a3b-abliterated-q3-strata-1m"
NOVEL = [
    ("prose", "Напиши деловым русским языком самостоятельный текст на 700 слов о том, как организовать работу небольшой мастерской с недельным планированием. Приведи три конкретных примера и разберись с исключениями."),
    ("analysis", "Analyze in detail how a small team should decide between two queue policies for nightly media rendering. Derive time and utilization accounting with examples and assumptions, and explain the consequences of variable job size. Write at least 700 words."),
    ("new-code", "Write one complete Python module implementing an in-memory text indexing and query engine. Include several algorithms, helpful comments, a parser for conjunction and phrases, and a complete example. Use the standard library only. Write the code only, with at least 100 lines."),
]

def get(url, timeout=7):
    with urlopen(url, timeout=timeout) as response:
        return json.load(response)

def stream(base, messages, limit, extra=None, timeout=120):
    body = {
        "model": MODEL, "messages": messages, "max_tokens": limit, "temperature": 0, "seed": 1729,
        "enable_thinking": False, "reasoning_effort": "none",
        "stream": True, "stream_options": {"include_usage": True},
    }
    body.update(extra or {})
    req = Request(base + "/v1/chat/completions", data=json.dumps(body).encode(),
                  headers={"Content-Type": "application/json"})
    first = None
    content = []
    calls = 0
    usage = {}
    finish = None
    done = False
    start = time.perf_counter()
    with urlopen(req, timeout=timeout) as response:
        for line in response:
            if not line.startswith(b"data: "):
                continue
            value = line[6:].strip()
            if value == b"[DONE]":
                done = True
                break
            chunk = json.loads(value)
            if chunk.get("error"):
                raise RuntimeError(chunk["error"])
            if chunk.get("usage"):
                usage = chunk["usage"]
            for choice in chunk.get("choices", []):
                delta = choice.get("delta") or {}
                text = delta.get("content") or ""
                if text or delta.get("reasoning_content") or delta.get("tool_calls"):
                    if first is None:
                        first = time.perf_counter() - start
                content.append(text)
                calls += len(delta.get("tool_calls", []))
                finish = choice.get("finish_reason") or finish
    if not done or not finish:
        raise RuntimeError(f"Unfinished API stream: {finish=}, {done=}")
    return {"text":"".join(content),"tool_deltas":calls,"finish_reason":finish,
            "sse_ttft_s":first,"wall_s":time.perf_counter()-start,"usage":usage}

def read_engine(base, is_strata):
    if is_strata:
        row = get(base + "/metrics")["requests"][0]
        return {
            "generated":row["engine_generated"], "decode_s":row["decode_ms"]/1000,
            "prefill_s":row["prompt_ms"]/1000, "engine_ttft_s":row["first_engine_token_s"],
            "prompt_tokens":row["prompt_total"], "reused":row["reused"],
            "drafts_accepted":row.get("drafts_accepted"), "drafts_offered":row.get("drafts_offered"),
        }
    row = get(base + "/v1/stats")["last_request"]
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
    expected = ast.dump(ast.parse(original.replace("row_037 = 108047","row_037 = 712345")))
    fence=chr(96)*3
    prompt = prefix(850) + "\n\nReturn the full Python file below verbatim with only one change: set row_037 to 712345. Preserve the comments and every line. Output code only.\n" + fence + "python\n" + original + fence
    def verify(output):
        raw = output.strip()
        if raw.startswith(fence):
            raw = raw.split("\n",1)[1].rsplit(fence,1)[0].strip()
        try:
            return expected == ast.dump(ast.parse(raw))
        except SyntaxError:
            return False
    return prompt, verify

def recall_case(records, marker):
    return f"Keeper code is {marker}. Memorize it.\n" + prefix(records) + "\nRepeat the keeper code only."

def guard_test(base):
    items = user("Look up the value in the local fixture.")
    extra = {"tools":[{"type":"function","function":{"name":"read","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}}],"tool_choice":"auto"}
    for i in range(4):
        ident = f"replay_{i}"
        items.extend([
            {"role":"assistant","content":None,"tool_calls":[{"id":ident,"type":"function",
             "function":{"name":"read","arguments":r'{"path":"fixture.txt"}'}}]},
            {"role":"tool","tool_call_id":ident,"content":"Fixture unchanged. Value is 4821."},
        ])
    result=stream(base,items,128,extra=extra,timeout=15)
    return (result["finish_reason"]=="stop" and result["tool_deltas"]==0 and
            "unchanged results" in result["text"])

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("profile")
    parser.add_argument("base")
    parser.add_argument("log",type=Path)
    parser.add_argument("--rounds",type=int,default=3)
    parser.add_argument("--deep",action="store_true")
    args=parser.parse_args()
    strata=args.profile=="strata"
    rows=[]
    def note(row):
        row.update(profile=args.profile)
        with args.log.open("a") as out:
            print(json.dumps(row,ensure_ascii=False),file=out)
        print(json.dumps(row,ensure_ascii=False),flush=True)
    if strata:
        h=get(args.base+"/health")
        assert h.get("loaded") and h.get("max_context")==204800,h
    else:
        status=get(args.base+"/v1/stats")
        assert status["kv"]["max_tokens"]==204800, status["kv"]
        note({"kind":"settings","kv":status["kv"],"prefill_chunk":status["prefill_chunk_tokens"],"drafter":status["drafter"],"gpu":status["gpu"]})
        if not guard_test(args.base):
            raise RuntimeError("Tool loop replay did not terminate with a normal SSE stop")
        note({"kind":"tool-loop","correct":True})

    def check(label, prompt, limit, verify=None, repeat=None):
        out=stream(args.base,user(prompt),limit)
        data=read_engine(args.base,strata)
        generated=data["generated"]
        if generated <= 0 or out["sse_ttft_s"] is None:
            raise RuntimeError("No generation recorded")
        row={"kind":label,**data,"repeat":repeat,"wall_s":round(out["wall_s"],4),
             "sse_ttft_s":round(out["sse_ttft_s"],4),"finish":out["finish_reason"],
             "correct":verify(out["text"]) if verify else bool(out["text"]),
             "usage_completion":out["usage"].get("completion_tokens")}
        note(row)
        rows.append(row)
        return row

    check("warmup","Reply with the exact string WARMUP-203 and nothing else.",32,lambda t:t.strip()=="WARMUP-203")
    for run in range(args.rounds):
        for label,prompt in NOVEL:
            check(label,prompt,512,repeat=run+1)
    prompt,verify = edit_case()
    check("edit-cold",prompt,3600,verify)
    check("edit-warm",prompt,3600,verify)
    if args.deep:
        marker="KALIN-437-BRAVO"
        probe=check("recall-probe",recall_case(120,marker),32,lambda t:t.strip()==marker)
        per_row=(probe["prompt_tokens"] - 35)/120
        count=int(196000/per_row)
        check("recall-196k",recall_case(count,marker),32,lambda t:t.strip()==marker)
    main_rows=[row for row in rows if row["kind"] in {name for name,_ in NOVEL}]
    summary={
        "kind":"summary","requests":len(main_rows),
        "weighted_decode_tps":round(sum(row["generated"]-1 for row in main_rows)/sum(row["decode_s"] for row in main_rows),2),
        "weighted_end_to_end_tps":round(sum(row["generated"] for row in main_rows)/sum(row["wall_s"] for row in main_rows),2),
        "median_ttft_s":round(statistics.median(row["sse_ttft_s"] for row in main_rows),4),
        "code_correct":all(row["correct"] for row in rows if row["kind"].startswith("edit-")),
        "quality":{row["kind"]:row["correct"] for row in rows if row["kind"].startswith(("edit-","recall-"))},
    }
    note(summary)

if __name__=="__main__":
    main()
