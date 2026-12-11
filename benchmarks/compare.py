import argparse
import json
import math
from pathlib import Path

from run import NOVEL, performance


def load(path):
    with path.open(encoding="utf-8") as file:
        rows = [json.loads(line) for line in file]
    if not rows or rows[0].get("kind") != "settings" or rows[0].get("schema") != 2:
        raise ValueError(f"{path.name}: ожидается журнал нового benchmarks/run.py")
    settings = rows[0]
    samples = [row for row in rows[1:] if row["kind"] not in {"summary", "tool-loop"}]
    plan = settings["plan"]
    if not plan or rows[-1]["kind"] != "summary" or len(samples) != len(plan):
        raise ValueError(f"{path.name}: прогон не завершён")
    for expected, sample in zip(plan, samples):
        if any(sample.get(key) != value for key, value in expected.items()):
            raise ValueError(f"{path.name}: порядок или содержимое запросов расходятся с планом")
        correct = sample.get("correct")
        if (expected["check"] is None and correct is not None) or (expected["check"] is not None and type(correct) is not bool):
            raise ValueError(f"{path.name}: отсутствует результат проверки {expected['kind']}")
    return settings, samples


def compare(baseline, candidate, target):
    ref, before = baseline
    new, after = candidate
    if any(ref[key] != new[key] for key in ("context", "model", "plan")):
        raise ValueError("Разные окна, входы, порядок или критерии качества. Повторите с одинаковыми параметрами.")

    def rate(value):
        return f"{value:.2f}" if value is not None else "—"

    names = [name for name, _ in NOVEL]
    print(f"{ref['profile']} → {new['profile']}, окно {ref['context']:,} токенов\n")
    print("| Нагрузка | Генерация, ток/с | Полный цикл, ток/с | До первого токена, с | Префилл, с | Выход, токенов |")
    print("| --- | ---: | ---: | ---: | ---: | ---: |")
    for title, kinds in [(name, [name]) for name in names] + [("Все запросы на скорость", names)]:
        old_rows = [row for row in before if row["kind"] in kinds]
        new_rows = [row for row in after if row["kind"] in kinds]
        base = performance(old_rows)
        improved = performance(new_rows)
        metrics = ("decode_tps", "end_to_end_tps", "median_ttft_s", "median_prefill_s")
        values = " | ".join(f"{rate(base[key])} → {rate(improved[key])}" for key in metrics)
        print(f"| {title} | {values} | {sum(row['generated'] for row in old_rows)} → {sum(row['generated'] for row in new_rows)} |")
    overall = improved["end_to_end_tps"] / base["end_to_end_tps"]
    print(f"\nПолная пропускная способность для коротких запросов: {overall:.2f}×.\n")
    print("| Контроль | Базовый | Кандидат | Время, с | Вход, токенов | Переиспользовано |")
    print("| --- | --- | --- | ---: | ---: | ---: |")
    failed = []
    for old, new in zip(before, after):
        if old["correct"] is None:
            continue
        name = f"{old['kind']} #{old['repeat']}" if old["repeat"] is not None else old["kind"]
        if not new["correct"]:
            failed.append(name)
        status = {True: "OK", False: "Ошибка"}
        print(f"| {name} | {status[old['correct']]} | {status[new['correct']]} | "
              f"{old['wall_s']:.2f} → {new['wall_s']:.2f} | {old['prompt_tokens']} → {new['prompt_tokens']} | "
              f"{old['reused']} → {new['reused']} |")
    if failed:
        print("\nКандидат не прошёл проверки: " + ", ".join(failed))
    misses_target = target is not None and overall < target
    if misses_target:
        print(f"\nЗамер ниже заданной цели {target:g}×.")
    return bool(failed) or misses_target


def main():
    parser = argparse.ArgumentParser(description="Сравнить два прогона Strata или Seppia с одинаковыми запросами.")
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--min-speedup", type=float)
    args = parser.parse_args()
    if args.min_speedup is not None and (not math.isfinite(args.min_speedup) or args.min_speedup <= 0):
        parser.error("--min-speedup должен быть положительным числом")
    try:
        return compare(load(args.baseline), load(args.candidate), args.min_speedup)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
