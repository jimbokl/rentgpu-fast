"""Run next-response tests on a private Seppia server. Never execute model-generated calls."""
import argparse
import hashlib
import json
from pathlib import Path
import signal
import time
from run import MODEL, exact, get, stream, tool_expectation, user

BASE="http://127.0.0.1:8098"
PROFILES={
    "auto64":dict(thinking_budget_tokens=65536),
    "cap4096":dict(thinking_budget_tokens=4096),
    "cap1024":dict(thinking_budget_tokens=1024),
    "cap256":dict(thinking_budget_tokens=256),
    "off":dict(thinking_budget_tokens=65536,enable_thinking=False,reasoning_effort="none"),
    "low":dict(thinking_budget_tokens=4096,enable_thinking=True,reasoning_effort="low"),
    "high":dict(thinking_budget_tokens=8192,enable_thinking=True,reasoning_effort="high"),
    "xhigh":dict(thinking_budget_tokens=65536,enable_thinking=True,reasoning_effort="xhigh"),
}


def emit(**row):
    print(json.dumps(row,ensure_ascii=False),flush=True)


def expire(*_):
    raise TimeoutError("per-request time limit")


def measure(system, name, case, profile, observe, iteration, timeout):
    messages = case.get("observed",case["messages"]) if observe else case["messages"]
    body = dict(model=MODEL, messages=[dict(role="system",content=system)]+messages,
                temperature=0,seed=1729,max_tokens=98304,stream=True,
                stream_options={"include_usage":True},**PROFILES[profile])
    if case.get("tools"):
        body.update(tools=case["tools"],tool_choice="auto")
    _, check = (tool_expectation(case["expected_tool_call"]) if "expected_tool_call" in case
                else exact(case["expected_text"]))
    signal.alarm(timeout)
    try:
        answer=stream(BASE,body,timeout=timeout-5)
    finally:
        signal.alarm(0)
    fail=check(answer)
    usage=answer["usage"]
    stats=get(BASE+"/v1/stats")["last_request"]
    thinking=usage.get("completion_tokens_details",{}).get("reasoning_tokens")
    if not isinstance(thinking, int) or not 0 <= thinking <= PROFILES[profile]["thinking_budget_tokens"]:
        raise RuntimeError("Missing or invalid reasoning count. Use the Q3 budget patch.")
    emit(case=name,profile=profile,iteration=iteration,observed=observe and "observed" in case,
         ok=fail is None,reason=fail,finish=answer["finish_reason"],text=bool(answer["text"].strip()),
         calls=len(answer["tool_calls"]),prompt=usage["prompt_tokens"],cached=stats.get("reused_tokens"),
         output=usage["completion_tokens"],thinking=thinking,
         ttft=round(answer["sse_ttft_s"],4),seconds=round(answer["wall_s"],4))


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--profiles",nargs="+",choices=list(PROFILES),default=["auto64","cap1024","off","cap256"])
    parser.add_argument("--only",nargs="+")
    parser.add_argument("--plain",action="store_true")
    parser.add_argument("--iteration",type=int,default=1)
    parser.add_argument("--deadline",type=int,default=0)
    parser.add_argument("--suite",default="cases.json")
    parser.add_argument("--context",type=int,choices=[204800,409600],default=409600)
    parser.add_argument("--timeout",type=int,default=90)
    args=parser.parse_args()
    if args.timeout < 10:
        parser.error("--timeout must be at least 10 seconds")
    signal.signal(signal.SIGALRM,expire)
    data=Path(args.suite).read_bytes()
    suite=json.loads(data)
    state=get(BASE+"/v1/stats")
    health=get(BASE+"/health")
    if not (health["loaded"] and health["model"]==MODEL and
            health["max_context"]==state["kv"]["max_tokens"]==args.context and
            state["kv"]["format"]=="seal2" and state["drafter"]["kind"]=="dflash2" and
            state.get("prefill_chunk_tokens")==8192):
        raise RuntimeError("Expected Q3 with DFlash2, SealKV2 and prefill 8192 at the requested context")
    emit(info="server",sha256=hashlib.sha256(data).hexdigest(),context=state["kv"]["max_tokens"],
         kv=state["kv"]["format"],drafter=state["drafter"]["kind"],prefill=state.get("prefill_chunk_tokens"),
         plain=args.plain,profiles=args.profiles,iteration=args.iteration)
    warmup={"messages":user("Reply only WARMUP-203"),"expected_text":"WARMUP-203"}
    measure(suite["system"],"warmup",warmup,"off",False,args.iteration,args.timeout)
    for i,name in enumerate(args.only or list(suite["cases"])):
        # Rotate the first profile to share the cost of a cold prefix fairly.
        offset=(i+args.iteration-1)%len(args.profiles)
        for profile in args.profiles[offset:]+args.profiles[:offset]:
            if args.deadline and time.time()>=args.deadline:
                raise TimeoutError("end of measurement window")
            measure(suite["system"],name,suite["cases"][name],profile,not args.plain,args.iteration,args.timeout)


if __name__=="__main__":
    main()
