"""Translate UTF-8 input to the same Rosetta message format as the benchmark."""

import argparse
import json
import re
import sys
from pathlib import Path


def build(pseudo, asm=None, arch=None, name="func0"):
    from tools.official.train.prompts import build_cleanup_messages

    if not pseudo.strip() or "\0" in pseudo or (asm and "\0" in asm):
        raise ValueError("use text from one decompiled function")
    if not re.fullmatch(r"[a-zA-Z_]\w*", name, re.ASCII):
        raise ValueError("invalid C function name")
    return build_cleanup_messages(pseudo.strip(), asm_snippet=asm, arch=arch, target_func_name=name)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--arch", choices=["x86_64", "aarch64"])
    p.add_argument("--asm", type=Path)
    p.add_argument("--name", default="func0")
    args = p.parse_args()
    if not Path("tools/official/train/prompts.py").is_file():
        p.error("run python prepare.py from RETEST first")
    pseudo = sys.stdin.buffer.read(1048577)
    if len(pseudo) > 1048576 or (args.asm and args.asm.stat().st_size > 1048576):
        p.error("input exceeds 1 MiB")
    try:
        messages = build(
            pseudo.decode("utf-8-sig"),
            args.asm.read_text(encoding="utf-8-sig").strip() if args.asm else None,
            args.arch,
            args.name,
        )
    except ValueError as exc:
        p.error(str(exc))
    print(json.dumps(messages))
