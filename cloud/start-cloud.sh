#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
port=${1:-8098}
[[ "$port" =~ ^[0-9]{1,5}$ ]] && ((port > 0 && port < 65536))
test -f .ready
mkdir -p logs
if [[ -e serve.failed ]]; then cat serve.failed >&2; exit 1; fi

exec 9>serve.lock
flock -n 9 || exit 0
export LD_LIBRARY_PATH="/usr/local/cuda-12.8/targets/x86_64-linux/lib:${LD_LIBRARY_PATH:-}"
export SEPPIA_STOP_TOOL_LOOPS=1
model="$root/model/UD-Q3_K_XL/Qwen4-35B-A3B-abliterated-UD-Q3_K_XL-00001-of-00002.gguf"
log="$root/logs/serve.log"
nohup bash -c '
    "$@" || {
        printf "Seppia завершилась с ошибкой. Подробности в logs/serve.log.\n" > serve.failed
        exit 1
    }
' seppia-launch "$root/bin/seppia" serve "$model" \
    --host 127.0.0.1 --port "$port" --ctx 204800 \
    --model-id qwen4-35b-a3b-abliterated-q3-strata-1m --no-vision --embed-host \
    --drafter dflash2 --drafter-path "$root/draft" --quant kv=seal2,draft=int8 \
    --temperature 0 --prefill-chunk 8192 --kv-disk off --max-queue 8 \
    >> "$log" 2>&1 < /dev/null &
printf '%s\n' "$!" > serve.pid
