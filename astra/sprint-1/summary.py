"""Verify complete runs, then compare latency only on cases every run solved."""
import argparse
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
from statistics import median

HERE = Path(__file__).resolve().parent


def read_runs(path, suite):
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    cases = json.loads(suite)
    n = len(cases)
    if not rows or len(rows) % (n + 1):
        raise ValueError(f"{path}: неполный прогон")
    settings = None
    for start in range(0, len(rows), n + 1):
        header, *run = rows[start:start + n + 1]
        profile = header["profile"]
        if profile not in ("full", "compact", "focus", "balanced"):
            raise ValueError("Неизвестный профиль")
        prompt = (HERE / f"{profile}.md").read_text().strip()
        if (header["prompt_sha256"] != sha256(prompt.encode()).hexdigest() or
                header["replay_sha256"] != sha256(suite).hexdigest()):
            raise ValueError(f"{profile}: изменена инструкция или задания")
        current = [header[k] for k in ("model", "seed", "temperature", "thinking")]
        if settings is not None and settings != current:
            raise ValueError("Разные условия генерации")
        settings = current
        for i, row in enumerate(run, 1):
            if (row["case"] != i or row["profile"] != profile or
                    not 0 <= row["cached"] <= row["input"] or type(row["correct"]) is not bool):
                raise ValueError(f"{profile}: ошибочная запись {i}")
        yield profile, run


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file", nargs="?", type=Path, default=HERE / "results.jsonl")
    args = parser.parse_args()
    suite = (HERE.parent / "replay-ru.json").read_bytes()
    runs = list(read_runs(args.file, suite))
    common = set.intersection(*[{r["case"] for r in run if r["correct"]} for _, run in runs])
    print("Общие успешные задания", sorted(common))
    print("Вариант   Верно   Вход  Новый  Выход    Все,с  С/успех  p50,с  p90,с  Лишние вызовы  Обрывы")
    cases = json.loads(suite)
    totals = {}
    for profile, run in runs:
        totals.setdefault(profile, []).extend(run)
    pooled = [(name + " Σ", rows) for name, rows in totals.items() if len(rows) > len(cases)]
    for profile, run in runs + pooled:
        ok = sum(r["correct"] for r in run)
        tokens = sum(r["input"] for r in run)
        fresh = tokens - sum(r["cached"] for r in run)
        output = sum(r["output"] for r in run)
        total = sum(r["wall_s"] for r in run)
        seconds = sorted(r["wall_s"] for r in run if r["case"] in common)
        cost = total / ok if ok else float("nan")
        p50 = median(seconds) if seconds else float("nan")
        p90 = seconds[ceil(.9 * len(seconds))-1] if seconds else float("nan")
        extra = [r["case"] for r in run if r["finish"] == "tool_calls" and
                 "expected_text" in cases[r["case"]-1]]
        cut = [r["case"] for r in run if r["finish"] == "length"]
        print(f"{profile:9} {str(ok)+'/'+str(len(run)):4} {tokens:6} {fresh:6} {output:6} {total:8.2f} {cost:8.2f}"
              f" {p50:6.2f} {p90:6.2f}  {str(extra):14} {cut}")


if __name__ == "__main__":
    main()
