"""Generate, compile and anonymize benign integer algorithms, then import Ghidra exports."""

import argparse
import hashlib
import json
import random
import struct
import subprocess
from pathlib import Path

from bench import DATA, SEED, line

WORK = Path("cache/fresh")
PROFILES = {
    "x64-O0": ("x86_64-linux-gnu", "O0"),
    "x64-O2": ("x86_64-linux-gnu", "O2"),
    "arm64-O2": ("aarch64-linux-gnu", "O2"),
}


def functions(seed):
    r = random.Random(seed)
    bias = r.randrange(9, 45)
    mul = r.randrange(7, 29, 2)
    shift = r.randrange(3, 12)
    mask = r.getrandbits(30) | 1
    # No libraries, floating constants, relocations or undefined signed shifts.
    return {
        "fold": f"unsigned int func0(const unsigned int *a,int n) {{unsigned int h={mask}u; for(int i=0;i<n;++i) h=(h^a[i])*{mul}u+(unsigned int)i; return h;}}",
        "bitfield": f"unsigned int func0(unsigned int x,unsigned int y) {{unsigned int m=({mask}u & (x ^ y));return ((x^m)<<{shift}) | ((x^m)>>{32 - shift});}}",
        "runs": f"int func0(const int *a,int n) {{int best=0,k=0; for(int i=0;i<n;i++) {{if(a[i]<{bias}) k++; else k=0; if(k>best)best=k;}}return best;}}",
        "state": f"int func0(const char *s) {{int q=0,c=0; for(;*s;s++){{if(*s=={65 + bias % 26}) q=!q; else if(q && *s>=48 && *s<=57)c++;}}return c;}}",
        "bounded": f"int func0(int a,int b) {{long v=(long)a*{mul}L+b; if(v < -{mask}) return -{mask};return v>{mask}?{mask}:(int)v;}}",
        "prefix": f"int func0(int *a,int n,int seed) {{unsigned int h=seed; for(int i=0;i<n;i++){{h+=(unsigned int)a[i]*{mul}u; a[i]=(int)h; h^=h>>{shift};}}return (int)h;}}",
        "lower_bound": f"int func0(const int *a,int n,int target) {{int l=0,h=n;while(l<h){{int m=l+((h-l)>>1);if(a[m]<target)l=m+1;else h=m;}}return l<n && a[l]==target?l:-{bias};}}",
        "packed": f"int func0(const unsigned char *a,int n) {{unsigned int total={bias};for(int i=1;i<n;i+=2)total+=(a[i-1]|(a[i]<<8))^{mask};return (int)total;}}",
        "digits": f"unsigned int func0(unsigned int a) {{unsigned int s=0;do{{s=s*{mul}u+a%{bias}u;a/={bias}u;}}while(a);return s;}}",
        "delta": f"int func0(int *a,int n) {{int last={bias};for(int i=0;i<n;i++){{int now=a[i];a[i]=(int)((unsigned int)now-(unsigned int)last);last=now;}}return last;}}",
        "parity": f"int func0(unsigned int x) {{int c={bias};while(x){{x &= x-1;c+=2;}}return c;}}",
        "window": f"int func0(const int *a,int n) {{int c=0; for(int i=2;i<n;i++)if(a[i-2]<a[i-1] && a[i-1]>a[i] && a[i-1]>{bias})c++;return c;}}",
    }


def extract_elf(obj):
    # ELF64 LE relocatable object. Only the anonymous .text bytes go to Ghidra.
    if obj[:6] != b"\x7fELF\x02\x01":
        raise ValueError("ELF64 little endian required")
    off = struct.unpack_from("<Q", obj, 40)[0]
    size, n, names = struct.unpack_from("<HHH", obj, 58)
    sections = [struct.unpack_from("<IIQQQQIIQQ", obj, off + size * i) for i in range(n)]

    def payload(s):
        return obj[s[4] : s[4] + s[5]]

    def string(table, i):
        return payload(table)[i:].split(b"\0", 1)[0].decode()

    indexes = {string(sections[names], s[0]): i for i, s in enumerate(sections)}
    if ".rela.text" in indexes or ".rel.text" in indexes:
        raise ValueError("unexpected relocations in code")
    idx = indexes[".text"]
    sym = sections[indexes[".symtab"]]
    addresses = {}
    for pos in range(sym[4], sym[4] + sym[5], sym[9]):
        name, info, _, sh, value, length = struct.unpack_from("<IBBHQQ", obj, pos)
        if sh == idx and info & 15 == 2:
            addresses[string(sections[sym[6]], name)] = value
    return payload(sections[idx]), addresses


def build(seed):
    WORK.mkdir(exist_ok=True, parents=True)
    (WORK / "seed").write_text(str(seed))
    source = "\n".join(c.replace("func0", f"case{i}") for i, c in enumerate(functions(seed).values()))
    for key, (target, opt) in PROFILES.items():
        cmd = [
            "clang",
            "-target",
            target,
            "-" + opt,
            "-fwrapv",
            "-ffreestanding",
            "-fno-vectorize",
            "-fno-slp-vectorize",
            "-fno-stack-protector",
            "-fno-jump-tables",
            "-c",
            "-x",
            "c",
            "-",
            "-o",
            "-",
        ]
        obj = subprocess.run(cmd, input=source.encode(), check=True, stdout=subprocess.PIPE).stdout
        text, entry = extract_elf(obj)
        (WORK / (key + ".bin")).write_bytes(text)
        (WORK / (key + ".offsets")).write_text(
            "\n".join(str(entry[f"case{i}"]) for i in range(len(functions(seed)))) + "\n"
        )
        print(key, len(text), hashlib.sha256(text).hexdigest())


PURPOSES = {
    "fold": "Combine each element with a running hash then multiply and add the index",
    "bitfield": "Select bits from two words by a fixed mask then rotate the result",
    "runs": "Measure the longest consecutive run below a threshold",
    "state": "Count decimal digits inside regions toggled by a delimiter",
    "bounded": "Clamp an affine combination of two signed integers to a symmetric interval",
    "prefix": "Overwrite each item with an accumulated value and mix its high bits into the next state",
    "lower_bound": "Find the leftmost occurrence in sorted data with a sentinel for absence",
    "packed": "Sum transformed little-endian pairs and ignore an incomplete final pair",
    "digits": "Reverse digits while changing the radix of the accumulator",
    "delta": "Store adjacent differences in place and return the original last item or the initial bias",
    "parity": "Return an affine function of the number of set bits",
    "window": "Count strict interior peaks above a threshold",
}
DISTRACTORS = [
    "Return the total count of elements below a threshold",
    "Find the rightmost matching position in sorted data",
    "Sum big-endian pairs and include the final byte padded with zero",
    "Store cumulative sums of all earlier values and return the maximum",
    "Count trailing zero bits and multiply the count by two",
    "Count adjacent pairs that are in increasing order",
    "Count all decimal digits outside quoted text",
    "Compute the remainder of an unsigned division by a constant",
    "Clamp a difference to a nonnegative range",
    "Reverse the order of bytes in a single integer",
    "Overwrite the array with sorted values and count swaps",
    "Compute a cyclic redundancy check using a lookup table",
]


def identify(rows, seed):
    rng = random.Random(seed + 1)
    tasks = []
    key = {}
    for r in rows:
        contents = list(PURPOSES.values()) + DISTRACTORS
        rng.shuffle(contents)
        options = {chr(65 + i): v for i, v in enumerate(contents)}
        tid = r["task_id"].replace("fresh-", "purpose-")
        # Labels and ground truth never go in the inference payload together.
        key[tid] = next(k for k, v in options.items() if v == PURPOSES[r["kind"]])
        prompt = (
            "What does this stripped function do? Select the most specific description. "
            "Return only the letter of the selected option.\n\n"
            + r["ghidra_pseudo"]
            + "\n"
            + r["asm"]
            + "\n"
            + "\n".join(k + ". " + v for k, v in options.items())
        )
        tasks.append(
            dict(
                id=tid,
                suite="purpose",
                cluster=hashlib.sha256(r["ref_code"].encode()).hexdigest()[:16],
                opt=r["opt"],
                messages=[dict(role="user", content=prompt)],
                max_tokens=32,
            )
        )
    rng.shuffle(tasks)
    (DATA / "purpose.jsonl").write_bytes("".join(map(line, tasks)).encode())
    (DATA / "purpose-key.json").write_text(json.dumps(key, sort_keys=True))


def collect():
    from tools.official.train.prompts import build_cleanup_messages

    seed = int((WORK / "seed").read_text())
    rows = []
    tasks = []
    for key, (target, opt) in PROFILES.items():
        for i, (category, ref) in enumerate(functions(seed).items()):
            file = WORK / f"{key}.{i}"
            code = file.with_suffix(f".{i}.c").read_text().strip()
            asm = file.with_suffix(f".{i}.asm").read_text().strip()
            if "func0(" not in code or len(code) < 28 or not asm:
                raise ValueError(file)
            tid = f"fresh-{seed}-{key}-{i:02d}"
            arch = target.split("-")[0]
            rows.append(
                dict(
                    task_id=tid,
                    func_name="func0",
                    ghidra_pseudo=code,
                    asm=asm,
                    arch=arch,
                    opt=opt,
                    ref_code=ref,
                    extra_deps="",
                    kind=category,
                    source_repo="local",
                )
            )
            msgs = build_cleanup_messages(code, asm_snippet=asm, arch=arch, target_func_name="func0")
            tasks.append(
                dict(
                    id=tid,
                    suite="fresh-" + key.split("-")[0],
                    cluster=hashlib.sha256(ref.encode()).hexdigest()[:16],
                    opt=opt,
                    messages=msgs,
                    max_tokens=1536,
                )
            )
    random.Random(seed).shuffle(tasks)
    DATA.mkdir(exist_ok=True)
    (DATA / "fresh.jsonl").write_bytes("".join(map(line, rows)).encode())
    (DATA / "local.jsonl").write_bytes("".join(map(line, tasks)).encode())
    identify(rows, seed)
    print(len(tasks), "blind tasks")


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("action", choices=["build", "collect"])
    p.add_argument("--seed", type=int, default=SEED)
    args = p.parse_args()
    if args.action == "build":
        build(args.seed)
    else:
        collect()
