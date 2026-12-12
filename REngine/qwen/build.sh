#!/usr/bin/env bash
# Build the Qwen S4 backend separately. Never replace the stock launcher or model.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
home=${QWEN_BUILD_HOME:-"$HOME/.cache/rengine-qwen"}
cuda=${CUDA_HOME:-/usr/local/cuda-12.8}
action=${1:-build}
case "$action" in build|source|check) ;; *) echo "usage: bash build.sh [source|build|check]" >&2; exit 2 ;; esac
mkdir -p "$home"
home=$(cd "$home" && pwd)
exec 9>"$home/build.lock"
flock -n 9 || exit 1
# Reuse Astra's pinned release and verification, even from a CRLF checkout.
astra=astra/sprint-3/windows-3090
inputs="$home/inputs"
mkdir -p "$inputs/$astra" "$inputs/patches"
for p in "$astra/build.sh" "$astra/seppia-budget.patch" patches/seppia-{bb,context-integrity,cuda128-build}.patch; do
    sed 's/\r$//' "$root/$p" >"$inputs/$p"
done
base=$(ASTRA_HOME="$home" bash "$inputs/$astra/build.sh" source | tail -1)
[[ -d "$base/src" && "$base" == "$home"/seppia-* ]]
patches=("$here"/seppia-{budget-local,kv,q8}.patch)
headers=()
case "${QWEN_DECODE:-0}" in
    0) ;;
    1)
        patches+=("$here/seppia-decode.patch")
        headers=("$here/kernels/re_iq3s.cuh" "$here/kernels/re_top16.cuh")
        ;;
    *) echo "QWEN_DECODE must be 0 or 1" >&2; exit 2 ;;
esac
key=$(cat "${patches[@]}" "${headers[@]}" | sha256sum | cut -c1-16)
src="$base-$key"
if [[ ! -d "$src" ]]; then
    stage=$(mktemp -d "$home/patched.XXXXXXXX")
    cp -a "$base/." "$stage/"
    (cd "$stage" && git apply --no-index "${patches[@]}")
    if (( ${#headers[@]} )); then
        cp "${headers[0]}" "$stage/src/kernels/moe/"
        cp "${headers[1]}" "$stage/src/models/common/"
    fi
    mv -T "$stage" "$src"
fi
echo "$src"
if [[ $action == source ]]; then exit 0; fi
build="$src-build-sm86"
if [[ $action == build ]]; then
    "$cuda/bin/nvcc" --version | grep 'release 12.8,'
    (cd "$src" && python3 scripts/perf_lint.py --strict)
    cmake -S "$src" -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_CUDA_COMPILER="$cuda/bin/nvcc" -DCMAKE_CUDA_ARCHITECTURES=86 \
        -DCMAKE_EXE_LINKER_FLAGS="-static-libstdc++ -static-libgcc" \
        -DSEPPIA_ENABLE_CUDA=ON -DSEPPIA_BUILD_CLI=ON -DSEPPIA_BUILD_TESTS=ON
    cmake --build "$build" --parallel "${JOBS:-2}" --target seppia \
        test_text_grammar test_tool_loop test_text_stream test_serve_stats_http
    ctest --test-dir "$build" -R '^(text_grammar|tool_loop|text_stream|serve_stats_http)$' \
        --output-on-failure
    echo "$build/seppia"
else
    c++ -std=c++20 -O3 -I"$src/src" -I"$src/include" -I"$cuda/include" \
        "$here/check_requant.cpp" -L"$build" -Wl,--start-group \
        -lseppia_kernels_dense -lseppia_core_cuda -lseppia_core_host -Wl,--end-group \
        -L"$cuda/lib64" -Wl,-rpath,"$cuda/lib64" -lcudart -o "$build/check_requant"
    "$build/check_requant"
    if (( ${#headers[@]} )); then
        "$cuda/bin/nvcc" -std=c++20 -O3 -arch=sm_86 -DNDEBUG -DSEPPIA_HAS_CUDA=1 \
            -I"$src/src" -I"$src/include" "$here/check_decode.cu" -L"$build" \
            -lseppia_core_cuda -lseppia_core_host -o "$build/check_decode"
        "$build/check_decode"
    fi
fi
