#!/usr/bin/env bash
# Optional Seppia runtime for the Windows+WSL workstation. Keep existing Qwen intact.
set -euo pipefail
cd "$(dirname "$0")"
engine=/opt/retest-engine
cache="$PWD/cache"
runtime="$engine/build/seppia"
model_name=rosetta-inkling2-mini-Q5_K_M.gguf
model_sha=53a55493377ccb99b950be4fb516783576675c0fd994a600823baedb31b58cae
sha=b4a6fc94446e5b1cf1b6dcd05af448844f785618
export PATH=/usr/local/cuda-12.8/bin:/usr/bin:/bin
export LD_LIBRARY_PATH=/usr/local/cuda-12.8/lib64:/usr/lib/wsl/lib
mkdir -p "$cache" results
verify() { printf '%s  %s\n' "$2" "$1" | sha256sum --status -c -; }
fetch() {
    if ! test -s "$1"; then
        curl -fsSL --retry 4 -C - "$3" -o "$1.part"
        verify "$1.part" "$2"
        mv "$1.part" "$1"
    fi
    verify "$1" "$2"
}
case "$1" in
build)
    fetch cache/seppia-src.tar.gz 8d3de6757ae2927dd6c64820e8795bf4be09617330023867840b17dd58d35363 "https://codeload.github.com/sfumato-ai/seppia/tar.gz/$sha"
    mkdir -p "$engine"
    if ! test -f "$engine/CMakeLists.txt"; then
        tar -xzf cache/seppia-src.tar.gz --strip-components=1 -C "$engine"
    fi
    for patch in "$PWD/seppia-q5_1.patch" "$PWD/seppia-inkling-layout.patch"; do
        if ! git -C "$engine" apply --reverse --check "$patch" >/dev/null 2>&1; then
            git -C "$engine" apply --check "$patch"
            git -C "$engine" apply "$patch"
        fi
    done
    mkdir -p "$engine/build"
    g++ -O2 -std=c++20 -I"$engine/src" check_q5_1.cpp -o "$engine/build/check-q5"
    "$engine/build/check-q5"
    # Upstream b4a6fc9 calls pdl_wait without including pdl.cuh in this TU.
    cmake -DCMAKE_PROJECT_INCLUDE="$PWD/sm86.cmake" -S "$engine"  -B "$engine/build" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_CUDA_ARCHITECTURES=86 -DSEPPIA_BUILD_TESTS=OFF -DCMAKE_CUDA_COMPILER=/usr/local/cuda-12.8/bin/nvcc
    nice -n 10 cmake --build "$engine/build" --target seppia -j 3
    ;;
draft)
    mkdir -p cache/dflash2
    url='https://huggingface.co/incoai/Inkling-2-Mini-DFlash2/resolve/4f9088ea66c21f2b99ed657d1941c306b03e84d2'
    fetch cache/dflash2/config.json d094e435eb939e01fca6297f637c5af35e3da4b552f8e1ab0a181cd278a1cefa "$url/config.json"
    fetch cache/dflash2/model.safetensors 217980ab00d116693fa5946df7bbfd967caf5fac1f529afd541fbd470ddb54ee "$url/model.safetensors"
    ;;
preflight)
    target="$engine/data/$model_name"
    [[ -x "$runtime" && -s "$target" && -s "$target.verified" ]]
    [[ "$(stat -c '%s %y %i' "$target")" == "$(cat "$target.verified")" ]]
    [[ -s cache/dflash2/config.json && -s cache/dflash2/model.safetensors ]]
    ;;
stage)
    # Recommended on WSL: avoid re-reading 20 GB over the Windows mount per launch.
    mkdir -p "$engine/data"
    target="$engine/data/$model_name"
    if [[ -e "$target" ]]; then
        verify "$target" "$model_sha"
    else
        cp "$cache/$model_name" "$target.part"
        verify "$target.part" "$model_sha"
        mv "$target.part" "$target"
    fi
    stat -c '%s %y %i' "$target" > "$target.verified"
    ;;
serve)
    format="${2:-native}"
    kv="${3:-seal2}"
    count="${4:-7}"
    context="${5:-32768}"
    prefill="${6:-1024}"
    [[ "$format" =~ ^(native|Q[458]_0)$ && "$kv" =~ ^(seal2|int8|bf16)$ && "$count" =~ ^[0-7]$ ]]
    [[ "$context" =~ ^[0-9]+$ && "$prefill" =~ ^[0-9]+$ ]]
    (( prefill >= 128 && prefill <= 3072 )) || { echo "Use prefill 128..3072" >&2; exit 1; }
    model="$cache/rosetta-compat-$format.gguf"
    if [[ "$format" == native ]]; then
        model="$engine/data/$model_name"
        [[ -s "$model.verified" && "$(stat -c '%s %y %i' "$model")" == "$(cat "$model.verified")" ]] || {
            echo 'Run bash engine.sh stage first' >&2
            exit 1
        }
    fi
    [[ -s "$model" && -x "$runtime" ]]
    if ss -ltn | grep -Eq ':(8098|8199) '; then echo 'GPU server still active' >&2;exit 1;fi
    opts=(--drafter none)
    quant="kv=$kv,dense=int8"
    if [[ "$count" != 0 ]]; then
        [[ -s cache/dflash2/model.safetensors ]]
        opts=(--drafter dflash2 --drafter-path "$cache/dflash2" --draft-tokens "$count")
        quant+=",draft=int8"
    fi
    echo "$$" >cache/engine.pid
    name="rosetta-seppia-$format-$kv-d$count"
    if [[ "$context" != 32768 ]]; then name+="-c$context"; fi
    exec "$runtime" serve "$model" --model-id "$name" --host 127.0.0.1 --port 8199 \
         --ctx "$context" --no-vision --embed-host --quant "$quant" --temperature 0 --kv-host-budget off --kv-disk off \
         --no-kv-grow --prefill-chunk "$prefill" "${opts[@]}" >cache/engine.log 2>&1
    ;;
stop)
    pid=$(cat cache/engine.pid)
    [[ "$pid" =~ ^[0-9]+$ && "$(readlink "/proc/$pid/exe")" == "$runtime" ]]
    grep -aq 'rosetta-seppia-' "/proc/$pid/cmdline"
    curl -fsS http://127.0.0.1:8199/health | python3 -c 'import json,sys; x=json.load(sys.stdin); assert not x["running"] and not x["waiting"]'
    kill -TERM "$pid"
    for i in {1..100}; do
        if ! kill -0 "$pid" 2>/dev/null; then exit 0; fi
        sleep 0.2
    done
    echo 'Seppia did not exit' >&2
    exit 1
    ;;
*) echo 'Usage: engine.sh build | draft | stage | serve [native] [seal2] [7] [32768] [1024] | stop';exit 2;;
esac
