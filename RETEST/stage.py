"""Download pinned files, verify hashes before use. Only the local Windows preset needs these."""

import concurrent.futures as cf
import hashlib
import json
import os
import sys
import time
import zipfile
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "cache"
MODEL = "rosetta-inkling2-mini-Q5_K_M.gguf"
URL = (
    "https://huggingface.co/hakutaku/rosetta-inkling2-mini-GGUF/resolve/e6446de7162cf293109df7b6abe76f31855521fc/"
    + MODEL
)
SHA = "53a55493377ccb99b950be4fb516783576675c0fd994a600823baedb31b58cae"
SIZE = 19906436256
LLAMA = "https://github.com/ggml-org/llama.cpp/releases/download/b13171/"
ZIPS = {
    "cudart-llama-bin-win-cuda-12.4-x64.zip": "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
    "llama-b13171-bin-win-cuda-12.4-x64.zip": "eeb76673d161f9711eccc069628d922ed2e21447f9204908a8b51c48bf07207b",
}


def check(path, expected):
    with open(path, "rb") as f:
        digest = hashlib.sha256()
        for b in iter(lambda: f.read(4 * 1024 * 1024), b""):
            digest.update(b)
        if digest.hexdigest() != expected:
            raise ValueError(f"SHA256 mismatch: {path}")


def download(workers=10):
    CACHE.mkdir(exist_ok=True)
    target = CACHE / MODEL
    if target.exists():
        check(target, SHA)
        return
    step = 64 * 1024 * 1024
    tmp = CACHE / (MODEL + ".part")
    meta = CACHE / "chunks.json"
    if not tmp.exists():
        with tmp.open("wb") as f:
            f.truncate(SIZE)
        meta.write_text("[]")
    done = set(json.loads(meta.read_text())) if meta.exists() else set()
    started = time.perf_counter()
    initial = len(done)

    def part(i):
        start = i * step
        end = min(start + step, SIZE) - 1
        for attempt in range(10):
            try:
                with requests.get(
                    URL, headers={"Range": f"bytes={start}-{end}"}, timeout=(20, 90), stream=True
                ) as resp:
                    resp.raise_for_status()
                    if resp.headers.get("Content-Range") != f"bytes {start}-{end}/{SIZE}":
                        raise ValueError(resp.headers.get("Content-Range"))
                    with tmp.open("r+b") as out:
                        out.seek(start)
                        for b in resp.iter_content(1024 * 1024):
                            if out.tell() + len(b) > end + 1:
                                raise ValueError("oversize")
                            out.write(b)
                        if out.tell() != end + 1:
                            raise ValueError("short read")
                return i
            except Exception as e:
                print(i, "retry", attempt, type(e).__name__, flush=True)
                if attempt == 9:
                    raise RuntimeError(f"Download failed on chunk {i}") from None
                time.sleep(min(2**attempt, 30))

    n = (SIZE + step - 1) // step
    with cf.ThreadPoolExecutor(workers) as pool:
        for fut in cf.as_completed([pool.submit(part, i) for i in range(n) if i not in done]):
            done.add(fut.result())
            mt = meta.with_suffix(".tmp")
            mt.write_text(json.dumps(sorted(done)))
            os.replace(mt, meta)
            print(
                len(done),
                "/",
                n,
                round((len(done) - initial) * step / (time.perf_counter() - started) / 1e6, 2),
                "MB/s",
                flush=True,
            )
    check(tmp, SHA)
    os.replace(tmp, target)
    print("SHA256 OK", target)


DRAFT = "Inkling-2-Mini-DFlash2-Draft-Q8_0.gguf"
DRAFT_SHA = "fb1401ea63549d7f669d2b7a676ef364b09b6866464478d9303e333631a7b168"


def draft():
    CACHE.mkdir(exist_ok=True)
    dest = CACHE / DRAFT
    if not dest.exists():
        src = (
            "https://huggingface.co/maternion/Inkling-2-Mini-DFlash2-GGUF/resolve/376876d5c1a89df5d7987fa0c2bcbf125e920f3d/"
            + DRAFT
        )
        tmp = dest.with_suffix(".part")
        with requests.get(src, stream=True, timeout=120) as resp, tmp.open("wb") as f:
            resp.raise_for_status()
            for b in resp.iter_content(1024 * 1024):
                f.write(b)
        check(tmp, DRAFT_SHA)
        os.replace(tmp, dest)
    check(dest, DRAFT_SHA)
    print("SHA256 OK", DRAFT)


def runtime():
    CACHE.mkdir(exist_ok=True)
    for name, h in ZIPS.items():
        dest = CACHE / name
        if not dest.exists() and dest.with_suffix(".part").exists():
            try:
                check(dest.with_suffix(".part"), h)
            except ValueError:
                pass
            else:
                os.replace(dest.with_suffix(".part"), dest)
        if not dest.exists():
            with (
                requests.get(LLAMA + name, stream=True, timeout=100) as resp,
                dest.with_suffix(".part").open("wb") as f,
            ):
                resp.raise_for_status()
                for b in resp.iter_content(1024 * 1024):
                    f.write(b)
            check(dest.with_suffix(".part"), h)
            os.replace(dest.with_suffix(".part"), dest)
        check(dest, h)
        with zipfile.ZipFile(dest) as z:
            z.extractall(CACHE / "llama")
        print("SHA256 OK", name)


if __name__ == "__main__":
    if "runtime" in sys.argv:
        runtime()
    elif "draft" in sys.argv:
        draft()
    else:
        download()
