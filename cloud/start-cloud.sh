#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
port=${1:-8098}
context=${2:-204800}
drafting=${3:-dflash2}
[[ "$port" =~ ^[0-9]{1,5}$ ]] && ((10#$port > 0 && 10#$port < 65536)) || exit 2
case "$context" in 32768|65536|131072|204800|409600|1048576) ;; *) exit 2 ;; esac
case "$drafting" in
    dflash2) drafter=(--drafter dflash2 --drafter-path "$root/draft") ;;
    off) drafter=(--drafter none) ;;
    *) exit 2 ;;
esac
test -f .ready
if [[ "$drafting" == dflash2 ]]; then test -f draft/model.safetensors && test -f draft/config.json || exit 1; fi
mkdir -p logs
if [[ -e serve.failed ]]; then cat serve.failed >&2; exit 1; fi

exec 9>serve.lock
flock -n 9 || exit 0
export LD_LIBRARY_PATH="/usr/local/cuda-12.8/targets/x86_64-linux/lib:${LD_LIBRARY_PATH:-}"
if [[ -f runtime-compat.sh ]]; then
    source ./runtime-compat.sh
    use_container_cuda
fi
export SEPPIA_STOP_TOOL_LOOPS=1
model="$root/model/UD-Q3_K_XL/Qwen4-35B-A3B-abliterated-UD-Q3_K_XL-00001-of-00002.gguf"
log="$root/logs/serve.log"
umask 077
unset ASTRA_CACHE_DIR
kv=(--kv-disk off)
cache_budget_gib() {
    python3 - "$1" /proc/meminfo /proc/self/cgroup /sys/fs/cgroup <<'PYTHON'
from pathlib import Path
import sys

gib = 1024 ** 3
shm = int(sys.argv[1]) * 1024
meminfo, membership, root = map(Path, sys.argv[2:])
try:
    available = next(int(line.split()[1]) * 1024 for line in meminfo.read_text().splitlines()
                     if line.startswith("MemAvailable:"))
    for line in membership.read_text().splitlines():
        _, controllers, path = line.split(":", 2)
        if not controllers:
            base, limit, usage = root, "memory.max", "memory.current"
        elif "memory" in controllers.split(","):
            base, limit, usage = root / "memory", "memory.limit_in_bytes", "memory.usage_in_bytes"
        else:
            continue
        # A container can expose the mount root or a nested service limit.
        directory = base
        for component in ("", *Path(path).parts[1:]):
            if component == "..":
                continue
            directory /= component
            if not (directory / limit).exists():
                continue
            value = (directory / limit).read_text().strip()
            if value != "max":
                available = min(available, int(value) - int((directory / usage).read_text()))
except (OSError, ValueError, IndexError, StopIteration):
    sys.exit(1)
# Keep half of available RAM for the engine and a spare GiB on tmpfs.
budget = min(16, shm // gib - 1, available // (2 * gib))
if budget < 4:
    sys.exit(1)
print(budget)
PYTHON
}
if grep -qx astra-s4 .ready; then
    # Keep snapshots in a private tmpfs directory, never in the rented volume.
    # Containers often have a 64 MiB /dev/shm. Leave headroom for staging.
    free_kib=$(df -Pk /dev/shm 2>/dev/null | awk 'NR==2 {print $4}' || true)
    if [[ $(stat -f -c %T /dev/shm 2>/dev/null || true) == tmpfs &&
          "$free_kib" =~ ^[0-9]+$ && "$free_kib" -ge 5242880 ]] &&
          budget=$(cache_budget_gib "$free_kib") && cache=$(mktemp -d /dev/shm/astra-kv.XXXXXXXX); then
        kv=(--kv-host-budget off --kv-disk "$cache" --kv-disk-budget "${budget}gb")
        export ASTRA_CACHE_DIR="$cache"
        printf 'Astra S4: tmpfs KV budget %s GiB\n' "$budget" >> "$log"
    else
        printf 'Astra S4: using automatic host KV parking (limited shared memory)\n' >> "$log"
    fi
    # The 1M profile relies on incremental mapping to fit 24 GiB.
    if (( context <= 409600 )); then kv+=(--no-kv-grow); fi
fi
nohup bash -c '
    cleanup() {
        if [[ ${ASTRA_CACHE_DIR:-} == /dev/shm/astra-kv.???????? ]]; then
            find "$ASTRA_CACHE_DIR" -maxdepth 1 -type f -delete
            rmdir "$ASTRA_CACHE_DIR"
        fi
    }
    trap cleanup EXIT
    # After an in-place test switch the previous listener may still be in TIME_WAIT.
    # Wait once before allocating VRAM. Never stop another listener or restart in a loop.
    port=$1
    shift
    if ! python3 - "$port" <<PYTHON
import errno
import socket
import sys
import time
for attempt in range(36):
    try:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", int(sys.argv[1])))
        break
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE or attempt == 35:
            raise
        time.sleep(2)
PYTHON
    then
        printf "Порт Seppia недоступен. См. logs/serve.log.\n" > serve.failed
        exit 1
    fi
    "$@" || {
        printf "Seppia завершилась с ошибкой. Подробности в logs/serve.log.\n" > serve.failed
        exit 1
    }
' seppia-launch "$((10#$port))" "$root/bin/seppia" serve "$model" \
    --host 127.0.0.1 --port "$((10#$port))" --ctx "$context" \
    --model-id qwen4-35b-a3b-abliterated-q3-strata-1m --no-vision --embed-host \
    "${drafter[@]}" --quant kv=seal2,draft=int8 \
    --temperature 0 --prefill-chunk 8192 "${kv[@]}" --max-queue 8 \
    >> "$log" 2>&1 < /dev/null &
printf '%s\n' "$!" > serve.pid
