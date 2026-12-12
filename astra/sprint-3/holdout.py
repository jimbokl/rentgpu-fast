"""Create independent algorithm, scheduling and long-context checks from cases.json."""
import json
from pathlib import Path
from math import prod
from run import recall_case, user


def crt(moduli, residues):
    p=prod(moduli)
    return sum(r*(p//m)*pow(p//m,-1,m) for m,r in zip(moduli,residues)) % p


def check(text, value):
    return {"messages":user(text),"expected_text":str(value)}


def main():
    system=json.loads(Path("cases.json").read_bytes())["system"]
    cases={}
    for i,(ms,rs) in enumerate([([17,19,23,29,31],[11,7,16,3,28]),([11,13,17,19],[4,9,13,8])],1):
        conditions=", ".join(f"n mod {m} = {r}" for m,r in zip(ms,rs))
        cases[f"crt{i}"]=check("Find the least positive n satisfying "+conditions+". Return only the decimal integer.",crt(ms,rs))
    nums=[5,-3,8,-11,6,9,-2,7,-13,4,0,9,-7,11,2]
    cases["subarray"]=check(f"Сколько непрерывных непустых подмассивов в {nums} имеют сумму 12 или больше? Верни только число.",
        sum(sum(nums[i:j])>=12 for i in range(len(nums)) for j in range(i+1,len(nums)+1)))
    jobs=[13,17,6,12,16,4,9,23,1,7,15]
    end=[0,0,0]
    for n in jobs: end[end.index(min(end))]+=n
    cases["lanes"]=check(f"Очередь FIFO. Все задачи поступили при t=0 в указанном порядке. Длительности в секундах {jobs}. Каждый из трёх свободных исполнителей сразу берёт очередную задачу целиком. В какой момент завершится последняя? Только число.",max(end))
    total=0
    for i in range(1,151):
        if i%7: total=(total+i*i)%97
    cases["loop"]=check("What does this Python function return for 150? Output only a number.\n"
      "def f(n):\n    a=0\n    for i in range(1,n+1):\n        if i % 7: a=(a+i*i)%97\n    return a",total)
    cases["conditional"]=check("A service retries up to twice after the first attempt. On each attempt it fails independently with probability 0.2. What is the expected total number of attempts for 1000 initial requests? Reply only with the integer.",1240)
    cases["quota"]=check("Три клиента делят 98304 токена в отношении 3:2:1, затем третий отдаёт четверть своей доли первому. Первый уже израсходовал 22751 токен. Сколько у него осталось? Верни только одно целое число.",98304//2+98304//24-22751)
    cases["context"]=check("Лимит окна 409600. 318903 уже занято историей, включая кэшированные токены. Схемы инструментов отдельно занимают 4172. Предел генерации 98304, рассуждение из него заняло 22057. Сколько токенов максимум осталось для финального текста? Только число.",min(98304,409600-318903-4172)-22057)
    for name,group in [("hard",cases),("long",{"history":check(recall_case(11000,"ARCHIVE-61257"),"ARCHIVE-61257")})]:
        Path(name+".json").write_text(json.dumps({"system":system,"cases":group},ensure_ascii=False))


if __name__=="__main__":
    main()
