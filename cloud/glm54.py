"""RentGPU Fast. Run over SSH on a fresh Teraferma pytorch instance."""
import concurrent.futures
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

REPO = "AtomicChat/GLM-5.4-Uncensored-GSQ-RCO-GGUF"
REV = "b04203c9b2245db6932e1792c597ae6b2e25a4b6"
PREFIX = "GLM-5.4-Uncensored-GSQ-RCO-IQ1_M"
SHARDS = [
    (39978083040, "23a22501f794a41ab0651faed6746fde5ac731f352b108e2b0cf01e022737fab"),
    (39617992864, "875e517b05c0f8dcf075ce0f020eee8afe81779ac81f3f427266c43a50fa4585"),
    (39265825312, "b6afb5bcc5d97c0053dda0b373369a691fa57960cb694d4a4154102deb62d12f"),
    (39934980480, "4e270147a52c64d3aca7cb4ee26dbf92e3a8d37142e3130c2d4493dc6ffa596a"),
    (26199785280, "581cad285a73341711f46e703f07048b19b2b0a98a46065623b4a3c06035ebd4"),
]
TOTAL = sum(s for s, _ in SHARDS)
release = "https://github.com/ggml-org/llama.cpp/releases/download/b13712/"
binary = "llama-b13712-bin-ubuntu-cuda-12.8-x64.tar.gz"
progress = 0
lock = threading.Lock()
started = last = 0


def log(text):
    print("GLM " + text, flush=True)


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(4 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def extract(name, digest):
    target = Path(name)
    if not target.is_file() or sha(target) != digest:
        subprocess.run(["curl", "-fsSL", "--retry", "2", "--max-time", "100", "-o",
                        name, release + name], check=True)
        if sha(target) != digest:
            raise RuntimeError("runtime hash")
    subprocess.run(["tar", "xzf", name, "--no-same-owner"], check=True)


def compatibility():
    # Resolve a private Ubuntu 24.04 runtime using signed metadata. No system upgrade.
    base = Path("noble").absolute()
    (base / "lists/partial").mkdir(parents=True, exist_ok=True)
    sources = base / "noble.list"
    sources.write_text("deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] "
                       "https://archive.ubuntu.com/ubuntu noble-updates main\n")
    apt = ["apt-get", "-o", "Dir::Etc::sourcelist=" + str(sources),
           "-o", "Dir::Etc::sourceparts=-", "-o", "Dir::State::lists=" + str(base / "lists"),
           "-o", "Dir::State::status=/dev/null", "-o", "Acquire::Languages=none",
           "-o", "Dir::Cache=" + str(base), "-o", "APT::Get::List-Cleanup=0"]
    subprocess.run(apt + ["update"], cwd=base, timeout=60, check=True)
    subprocess.run(apt + ["download", "libc6", "libgcc-s1", "libstdc++6", "libgomp1"],
                   cwd=base, timeout=60, check=True)
    for package in base.glob("*.deb"):
        subprocess.run(["dpkg-deb", "-x", package, base], check=True)
    lib = base / "usr/lib/x86_64-linux-gnu"
    return [str(lib / "ld-linux-x86-64.so.2"), "--library-path", str(lib)]


def runtime():
    log("runtime b13712")
    extract(binary, "4def28d6cc87846414c502ff105a03d93e961e9f8079830963d03a3331cafeb2")
    exe = next(Path(".").rglob("llama-server")).absolute()
    env = os.environ.copy()
    libs = [str(exe.parent), "/usr/local/cuda/lib64", env.get("LD_LIBRARY_PATH", "")]
    for root in ("/usr/local/lib", "/opt/conda/lib", "/venv/lib"):
        libs += [str(p) for p in Path(root).glob("python*/site-packages/nvidia/*/lib")]
    # Conda's Python can load libgomp even when the server executable cannot.
    # Check the real executable. An explicit loader changes /proc/self/exe,
    # so keep ggml's dynamically loaded backends in the working directory.
    loader = []
    bundled = False
    for attempt in range(3):
        env["LD_LIBRARY_PATH"] = ":".join(p for p in libs if p)
        command = loader + [str(exe)]
        if loader:
            command[2] += ":" + env["LD_LIBRARY_PATH"]
        devices = subprocess.run(command + ["--list-devices"], cwd=exe.parent, env=env, text=True,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        Path("devices.log").write_text(devices.stdout)
        if devices.returncode == 0 and "CUDA0:" in devices.stdout:
            return command, env
        if not loader and ("GLIBC" in devices.stdout or "libgomp.so" in devices.stdout):
            loader = compatibility()
        elif not bundled:
            extract("cudart-" + binary, "0053e9a6df6bca6922854aede7ac79cf4783828a6c3188dd7afef788ca34fcda")
            libs[:0] = [str(p.parent.absolute()) for p in Path(".").rglob("libcu*.so*")]
            bundled = True
        else:
            break
    raise RuntimeError("no CUDA device")


def download_segment(args):
    global progress, last
    fd, url, size, offset, end = args
    for attempt in range(5):
        try:
            request = urllib.request.Request(
                f"{url}?download=true&start={offset}&try={attempt}",
                headers={"Range": f"bytes={offset}-{end}", "Accept-Encoding": "identity"})
            with urllib.request.urlopen(request, timeout=20) as r:
                if r.status != 206 or r.headers.get("Content-Range") != f"bytes {offset}-{end}/{size}":
                    raise IOError("range")
                while offset <= end:
                    data = r.read(2 << 20)
                    if not data or os.pwrite(fd, data, offset) != len(data):
                        raise IOError("range write")
                    offset += len(data)
                    with lock:
                        progress += len(data)
                        now = time.monotonic()
                        if now - last >= 5:
                            log(f"download {progress/1e9:.2f}/185 GB {progress*8e-6/(now-started):.0f} Mbps")
                            last = now
            return
        except OSError as e:
            if offset > end:
                return
            if attempt == 4:
                raise RuntimeError(f"range failed {getattr(e, 'code', type(e).__name__)}") from e
            time.sleep(1 + attempt)


def verify(path, digest):
    if sha(path) != digest:
        raise RuntimeError("weight hash " + path.name)
    path.rename(path.with_suffix(""))


def weights():
    global started, progress
    started = time.monotonic()
    checks = []
    step = 256 << 20
    # Sequential shards allow SHA verification to overlap the following download.
    with concurrent.futures.ThreadPoolExecutor(2) as hashes:
        for n, (size, digest) in enumerate(SHARDS, 1):
            name = f"{PREFIX}-{n:05}-of-00005.gguf"
            if Path(name).is_file() and Path(name).stat().st_size == size:
                progress += size
                continue
            url = f"https://huggingface.co/{REPO}/resolve/{REV}/{name}"
            temp = Path(name + ".part")
            with temp.open("wb") as f:
                f.truncate(size)
                jobs = ((f.fileno(), url, size, i, min(size, i + step) - 1) for i in range(0, size, step))
                with concurrent.futures.ThreadPoolExecutor(16) as pool:
                    futures = [pool.submit(download_segment, job) for job in jobs]
                    try:
                        for future in concurrent.futures.as_completed(futures):
                            future.result()
                    finally:
                        for future in futures:
                            future.cancel()
            checks.append(hashes.submit(verify, temp, digest))
            for future in checks:
                if future.done():
                    future.result()
        log("checking SHA-256")
        for future in checks:
            future.result()
    log(f"verified 5 shards in {time.monotonic()-started:.1f}s")


def main():
    os.umask(0o077)
    count, cpus = map(int, sys.argv[1:3])
    guard = open("setup.lock", "a")
    fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if shutil.disk_usage(".").free < TOTAL + (6 << 30) and not list(Path(".").glob("*.gguf*")):
        raise RuntimeError("short disk")
    if "parallel" in sys.argv[3:]:
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            download = pool.submit(weights)
            exe, env = runtime()
            download.result()
    else:
        exe, env = runtime()
        weights()
    devices = Path("devices.log").read_text()
    if any(f"CUDA{i}:" not in devices for i in range(count)):
        raise RuntimeError("GPU count")
    threads = min(32, max(4, cpus // 2), len(os.sched_getaffinity(0)))
    model = Path(PREFIX + "-00001-of-00005.gguf").absolute()
    cmd = exe + ["-m", str(model), "--alias", "glm-5.4-iq1m",
           "--host", "127.0.0.1", "--port", "18097", "--jinja", "-c", "4096", "-np", "1",
           "-t", str(threads), "-b", "512", "-ub", "256", "-fa", "auto", "--fit", "on",
           "--fit-target", "2048", "--cache-ram", "0", "--no-warmup",
           "--reasoning-effort", "low", "--reasoning-budget", "256"]
    log("loading GLM Loop")
    with open("server.log", "w") as out:
        os.dup2(out.fileno(), 1)
        os.dup2(out.fileno(), 2)
        os.set_inheritable(guard.fileno(), True)
        os.chdir(Path(exe[-1]).parent)
        os.execve(cmd[0], cmd, env)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        log("error " + (str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__))
        raise
