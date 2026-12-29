"""One local chat probe against a running GLM profile. Does not rent a GPU."""

import argparse
import json
import time
import urllib.request


PROMPTS = {
    "logic": "На складе 120 ящиков. Сначала вывезли четверть, потом треть оставшихся, затем вернули 7. Сколько теперь? Ответь только числом.",
    "plan": "Design a deep web search for open strategies and paid closed robots trading XAUUSD. Give 4 concrete search queries covering old forum archives, private scripts, commercial EA and code, as a JSON list. Max 65 words.",
    "review": "Analyse these XAUUSD web search findings for a Russian researcher. In Russian, group the six by trading logic and public access. Cite IDs. Say which two overlap, what remains hidden and how to falsify one claim. No new facts or buy advice. Max 150 words.\nA ForexFactory NY open 3min range breakout, published method.\nB GitHub kaleemullahkhan786 XAUUSD Hedge EA: buy and sell grid, lot doubling.\nC Paid MQL5 200745 Gold Scalper Pro: trend, M15, ADX, half off at 1R.\nD Paid MQL5 184529 Xauusd Scalper Gold MT5: higher trend, lower entry, swing SL.\nE Paid MQL5 138496 XAU Breakout Scalper: ZigZag breakout plus SuperTrend.\nF Myfxbook Gold Orion FX Scalper: time window, no code shown. Reviews for free MQL5 147332 prove nothing.",
    "archive": "Source check. In 25 words distinguish two XAUUSD robots. A: 2006 agold.mql for MT3 M1. B: GoldScalperM15 on GitHub, MT5 Asian session breakout. Can they be identical?",
}


def ask(task, limit, effort):
    data = {
        "model": "glm-5.4-iq1m",
        "messages": [{"role": "user", "content": PROMPTS[task]}],
        "temperature": 0,
        "max_tokens": limit,
        "reasoning_effort": effort,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    request = urllib.request.Request(
        "http://127.0.0.1:18097/v1/chat/completions",
        data=json.dumps(data).encode(),
        headers={"Content-Type": "application/json"},
    )
    start = time.monotonic()
    stats = {"task": task, "ttft": None, "first_answer": None, "finish": None}
    answer = []
    with urllib.request.urlopen(request, timeout=300) as res:
        for raw in res:
            if not raw.startswith(b"data:"):
                continue
            payload = raw[5:].strip()
            if payload == b"[DONE]":
                break
            event = json.loads(payload)
            if "error" in event:
                raise RuntimeError(event["error"])
            if event.get("timings"):
                stats["perf"] = event["timings"]
            if event.get("usage"):
                stats["usage"] = event["usage"]
            for choice in event.get("choices") or []:
                delta = choice.get("delta") or {}
                elapsed = round(time.monotonic() - start, 3)
                if stats["ttft"] is None and (
                    delta.get("content")
                    or delta.get("reasoning_content")
                    or delta.get("reasoning")
                ):
                    stats["ttft"] = elapsed
                if delta.get("content"):
                    if stats["first_answer"] is None:
                        stats["first_answer"] = elapsed
                    answer.append(delta["content"])
                if choice.get("finish_reason"):
                    stats["finish"] = choice["finish_reason"]
    stats["total"] = round(time.monotonic() - start, 3)
    stats["answer"] = "".join(answer)
    return stats


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", choices=list(PROMPTS))
    parser.add_argument("--limit", type=int, default=1024)
    parser.add_argument("--effort", choices=["low", "high"], default="low")
    args = parser.parse_args()
    if not 1 <= args.limit <= 3072:
        parser.error("--limit must be in 1..3072")
    result = ask(args.task, args.limit, args.effort)
    print(json.dumps(result, ensure_ascii=False))
    if not result["answer"].strip() or result["finish"] != "stop":
        raise SystemExit(1)
