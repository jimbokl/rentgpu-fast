"""Freeze the same inputs for every GPU profile. Run from ASTRA on the Mac."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sprint-2"))
from replay import observe


def exact(prompt, answer):
    return {"messages": [{"role":"user", "content":prompt}], "expected_text":str(answer)}


def validation():
    # Held out from the original Russian replay set.
    return [
        exact("Два фоновых задания стартуют на секундах 12 и 37 и длятся 45 и 36 секунд. После обоих проверка занимает 9 секунд. Сколько секунд от отметки 0 до конца проверки? Только число.", max(12+45,37+36)+9),
        exact("После входа в 235000 токенов окно 409600. Лимит всей генерации 98304, на размышления уже потрачено 13513. Какой максимум токенов ещё можно вывести? Только целое число.",min(409600-235000,98304)-13513),
        exact("Найди минимальное положительное целое, которое даёт остаток 8 при делении на 13, 3 при делении на 17 и 6 при делении на 19. Верни только число.",next(n for n in range(1,13*17*19) if n%13==8 and n%17==3 and n%19==6)),
        exact("A Python loop starts at n=83. While n is greater than 1, set n to n//2 when even, or 3*n+1 when odd. What is n after exactly 12 iterations? Reply with only the integer.", collatz(83,12)),
        exact("Запросы A, B, C одновременно встали в очередь в этом порядке. Два слота. Длительности 12, 4 и 7 секунд. Дальше D ждёт B и C, работает 8 секунд. Когда завершится D? Верни только число.",4+7+8),
        exact("В JavaScript выражение (a ?? b) || c при a=0, b=7, c=11 возвращает какое значение? Только число.",11),
        exact("Сколько целых чисел от 1 до 500 включительно делятся на 7 или 11, но не на оба числа? Верни только число.",500//7+500//11-2*(500//77)),
    ]


def collatz(n, steps):
    for _ in range(steps):
        n = n//2 if n%2==0 else n*3+1
    return n


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmarks",type=Path,required=True)
    parser.add_argument("destination",type=Path)
    args = parser.parse_args()
    cases = {}
    groups = {"ru":ROOT/"replay-ru.json","extra":ROOT/"sprint-2/extra.json",
              "code":args.benchmarks/"coding-replay.json","tools":args.benchmarks/"coding-tool-replay.json"}
    for group, path in groups.items():
        for i, case in enumerate(json.loads(path.read_text()),1):
            cases[f"{group}{i}"]=case
    for i, case in enumerate(validation(),1):
        cases[f"check{i}"]=case
    assert len(cases)==24
    annotated = observe([c["messages"] for c in cases.values()])
    for case, messages in zip(cases.values(), annotated):
        if messages != case["messages"]:
            case["observed"]=messages
    suite = {"system":(ROOT/".bb/AGENTS.md").read_text().strip(),"cases":cases}
    encoded = json.dumps(suite,ensure_ascii=False,sort_keys=True).encode()
    args.destination.write_bytes(encoded)
    print("tasks",len(cases),"annotations",[k for k,c in cases.items() if "observed" in c],"sha256",sha256(encoded).hexdigest())


if __name__=="__main__":
    main()
