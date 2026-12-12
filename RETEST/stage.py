"""Download pinned files, verify hashes before use. Only the local Windows preset needs these."""

import concurrent.futures as cf
import hashlib
import json
import os
import subprocess
import sys
import struct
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


def direct_template():
    """Prefill Inkling's text channel exactly as Seppia does in no-thinking mode."""
    with (CACHE / MODEL).open("rb") as f:
        header = f.read(16 * 1024 * 1024)
    key = b"tokenizer.chat_template"
    pos = header.index(key) + len(key)
    kind, length = struct.unpack_from("<IQ", header, pos)
    template = header[pos + 12 : pos + 12 + length]
    if (
        kind != 8
        or hashlib.sha256(template).hexdigest()
        != "53a9035f3255945704b5857657cfb00c1165090c0641c4f782a0cbf268cc16dc"
    ):
        raise ValueError("unexpected Rosetta template")
    suffix = (
        b"{%- if add_generation_prompt and not enable_thinking -%}"
        b"{{- '<|message_model|><|content_text|>' -}}{%- endif -%}"
    )
    (CACHE / "direct.jinja").write_bytes(template + suffix)


def fetch_pinned(path, url, sha):
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        tmp = path.with_suffix(".part")
        with requests.get(url, stream=True, timeout=120) as r, tmp.open("wb") as out:
            r.raise_for_status()
            for block in r.iter_content(1024 * 1024):
                out.write(block)
        check(tmp, sha)
        os.replace(tmp, path)
    check(path, sha)


def native():
    """Fetch the shared Seppia/DFlash2 inputs on Windows, even if WSL is offline."""
    rev = "b4a6fc94446e5b1cf1b6dcd05af448844f785618"
    archive = CACHE / "seppia-src.tar.gz"
    fetch_pinned(
        archive,
        "https://codeload.github.com/sfumato-ai/seppia/tar.gz/" + rev,
        "8d3de6757ae2927dd6c64820e8795bf4be09617330023867840b17dd58d35363",
    )
    draft_url = "https://huggingface.co/incoai/Inkling-2-Mini-DFlash2/resolve/4f9088ea66c21f2b99ed657d1941c306b03e84d2/"
    for name, sha in {
        "config.json": "d094e435eb939e01fca6297f637c5af35e3da4b552f8e1ab0a181cd278a1cefa",
        "model.safetensors": "217980ab00d116693fa5946df7bbfd967caf5fac1f529afd541fbd470ddb54ee",
    }.items():
        fetch_pinned(CACHE / "dflash2" / name, draft_url + name, sha)
    src = CACHE / "seppia"
    src.mkdir(exist_ok=True)
    if not (src / "CMakeLists.txt").is_file():
        subprocess.run(["tar", "-xzf", str(archive), "--strip-components=1", "-C", str(src)], check=True)
    for patch in ("seppia-q5_1.patch", "seppia-inkling-layout.patch", "seppia-msvc.patch"):
        cmd = ["git", "-C", str(src), "apply"]
        if subprocess.run(
            cmd + ["--reverse", "--check", str(ROOT / patch)], stderr=subprocess.DEVNULL
        ).returncode:
            subprocess.run(cmd + ["--check", str(ROOT / patch)], check=True)
            subprocess.run(cmd + [str(ROOT / patch)], check=True)
    print("Seppia sources and DFlash2 ready")


if __name__ == "__main__":
    if "runtime" in sys.argv:
        runtime()
    elif "native" in sys.argv:
        native()
    elif "template" in sys.argv:
        direct_template()
    elif "draft" in sys.argv:
        draft()
    else:
        download()
