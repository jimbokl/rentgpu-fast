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
nohup bash -c '
    "$@" || {
        printf "Seppia завершилась с ошибкой. Подробности в logs/serve.log.\n" > serve.failed
        exit 1
    }
' seppia-launch "$root/bin/seppia" serve "$model" \
    --host 127.0.0.1 --port "$((10#$port))" --ctx "$context" \
    --model-id qwen4-35b-a3b-abliterated-q3-strata-1m --no-vision --embed-host \
    "${drafter[@]}" --quant kv=seal2,draft=int8 \
    --temperature 0 --prefill-chunk 8192 --kv-disk off --max-queue 8 \
    >> "$log" 2>&1 < /dev/null &
printf '%s\n' "$!" > serve.pid
