#!/usr/bin/env bash
# Local experiment only. No rental, cloud login, public port or BB profile changes.
set -Eeuo pipefail
umask 077
here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
mode=${1:-check}
ctx=${ASTRA_CONTEXT:-409600}
export ASTRA_HOME=${ASTRA_HOME:-"$HOME/.cache/astra-3090"}
export CUDA_HOME=${CUDA_HOME:-/usr/local/cuda-12.8}
export LD_LIBRARY_PATH="$CUDA_HOME/targets/x86_64-linux/lib:/usr/lib/wsl/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export PATH="/usr/lib/wsl/lib:$PATH"
die() { echo "$*" >&2; exit 1; }
case "$mode" in
    check) exec python3 -B "$here/matrix.py" check ;;
    build|weights|all|smoke|pair|full|serve|pi) ;;
    *) die "Use check, build, weights, smoke, pair, full, pi, serve or all" ;;
esac
[[ "$ctx" == 409600 || "$ctx" == 204800 ]] || die 'ASTRA_CONTEXT must be 409600 or 204800'
[[ "$ASTRA_HOME" == /* ]] || die 'ASTRA_HOME must be an absolute path'
mkdir -p "$ASTRA_HOME"
cd "$ASTRA_HOME"
exec 9>experiment.lock
flock -n 9 || die 'Another experiment is running'
gpu=$(nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader,nounits)
echo "$gpu"
[[ "$gpu" != *$'\n'* && "$gpu" =~ RTX\ 3090,\ *([0-9]+), ]] || die 'Expected one RTX 3090'
(( BASH_REMATCH[1] >= 23000 )) || die 'Expected the 24 GB card'
if [[ "$mode" == build || "$mode" == all ]]; then
    bash "$here/build.sh"
    if [[ "$mode" == build ]]; then exit 0; fi
fi
# Use the same model revisions, shard names and SHA-256 values as RentGPU Fast.
export RENTGPU_WEIGHTS_DIR="$ASTRA_HOME/weights"
weight_downloader=seppia
source "$root/shared-weights.sh"
verify() { printf '%s  %s\n' "$2" "$1" | sha256sum --status -c -; }
fetch() {
    local url=$1 file=$2 hash=$3
    if [[ "$mode" != weights && "$mode" != all ]]; then
        echo "Weight missing or corrupt. Run weights first." >&2
        return 1
    fi
    echo "Downloading ${file##*/}"
    curl -fL --retry 5 --connect-timeout 25 --speed-limit 1024 --speed-time 90 \
        -C - "$url" -o "$file.part" || return 1
    if ! verify "$file.part" "$hash"; then
        echo "Wrong SHA-256 for ${file##*/}" >&2
        mv "$file.part" "$file.failed-$$"
        return 1
    fi
    mv "$file.part" "$file"
}
if [[ "$mode" != weights ]]; then
    [[ -x seppia-sm86 ]] || die 'Run build first'
    sha256sum -c seppia-sm86.sha256
fi
fetch_model_shard 1 model
fetch_model_shard 2 model
fetch_draft_weights draft
if [[ "$mode" == weights ]]; then exit 0; fi
if [[ "$mode" == all ]]; then mode=full; fi
if [[ "$mode" == pi ]]; then
    [[ "$ctx" == 409600 ]] || die 'The original Pi profile needs 409600'
    command -v pi >/dev/null || die 'Install Pi 1.10.0 in WSL'
fi
python3 - <<'PY'
import socket
with socket.socket() as sock:
    sock.bind(("127.0.0.1",8098))
PY
mkdir -p runs
out=$(mktemp -d "$ASTRA_HOME/runs/$(date -u +%Y%m%dT%H%M%SZ)-$mode-XXXXXXXX")
echo "Run directory: $out"
printf 'gpu,memory_mib,driver\n%s\n' "$gpu" > "$out/device.csv"
cp seppia-sm86.sha256 "$out/"
printf '%s\n' "$ctx" > "$out/context.txt"
export SEPPIA_STOP_TOOL_LOOPS=1
./seppia-sm86 serve "model/$model_shard_prefix-00001-of-00002.gguf" \
    --host 127.0.0.1 --port 8098 --ctx "$ctx" --model-id qwen4-35b-a3b-abliterated-q3-strata-1m \
    --no-vision --embed-host --drafter dflash2 --drafter-path "$PWD/draft" \
    --quant kv=seal2,draft=int8 --temperature 0 --prefill-chunk 8192 --kv-disk off --max-queue 8 \
    > "$out/server.log" 2>&1 &
server=$!
cleanup() {
    if kill -0 "$server" 2>/dev/null; then
        kill -TERM "$server" 2>/dev/null || true
        for _ in {1..20}; do
            if ! kill -0 "$server" 2>/dev/null; then wait "$server" 2>/dev/null || true; return; fi
            sleep 0.5
        done
        kill -KILL "$server" 2>/dev/null || true
    fi
    wait "$server" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ready=0
for _ in {1..240}; do
    kill -0 "$server" 2>/dev/null || break
    if curl --noproxy '*' -fs --max-time 3 http://127.0.0.1:8098/health |
        python3 -c 'import json,sys; h=json.load(sys.stdin); sys.exit(not (h.get("loaded") and h.get("max_context")==int(sys.argv[1]) and h.get("model")=="qwen4-35b-a3b-abliterated-q3-strata-1m"))' "$ctx" 2>/dev/null; then
        ready=1
        break
    fi
    sleep 2
done
if [[ "$ready" != 1 ]]; then
    tail -25 "$out/server.log" >&2
    die "Check $out/server.log. For out-of-memory errors try ASTRA_CONTEXT=204800."
fi
case "$mode" in
    serve) echo 'Ready on 127.0.0.1:8098. Stop with Ctrl+C.'; wait "$server" ;;
    pi) bash "$here/pi.sh" "$out" ;;
    *) python3 -B "$here/matrix.py" "$mode" --context "$ctx" --output "$out/http" ;;
esac
