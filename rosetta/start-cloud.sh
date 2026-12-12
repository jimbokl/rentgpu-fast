#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
[[ ${1:-8098} == 8098 && ${2:-32768} == 32768 && ${3:-off} == off ]] || exit 2
grep -qx rosetta-b13171 .ready
[[ ! -e serve.failed && -s model/rosetta.gguf ]]
exec 9>serve.lock
flock -n 9 || exit 0
umask 077
source ./runtime.sh
nohup bash -c '
    "$@" || {
        printf "Rosetta завершилась с ошибкой. См. logs/serve.log.\n" > serve.failed
        exit 1
    }
' rosetta-launch "${server[@]}" -m "$PWD/model/rosetta.gguf" \
    --host 127.0.0.1 --port 8098 --alias rosetta-inkling2-mini-q5-k-m \
    --ctx-size 32768 --parallel 1 --fit off --n-gpu-layers all --flash-attn on \
    --batch-size 512 --ubatch-size 128 --temp 0 --jinja --no-ui --no-mmproj --no-context-shift \
    >> logs/serve.log 2>&1 </dev/null &
printf '%s\n' "$!" > serve.pid
