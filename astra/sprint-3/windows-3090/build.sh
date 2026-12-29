#!/usr/bin/env bash
# Local builds default to SM86. Cloud packaging also builds SM89 from the same sources.
set -Eeuo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
cache=${ASTRA_HOME:-"$HOME/.cache/astra-3090"}
cuda=${CUDA_HOME:-/usr/local/cuda-12.8}
arch=${ASTRA_CUDA_ARCH:-86}
case "$arch" in 86|89) ;; *) exit 2 ;; esac
ref=a24f3951b48bfc418233e78616c1cb8b9385c7e1
archive_hash=1c222ebe26815e1c6a790d399182f8d11da4785522e7a7306cef4b86d1805630
mkdir -p "$cache"
cd "$cache"
cache=$PWD
patches=("$root/patches/seppia-cuda128-build.patch" "$root/patches/seppia-bb.patch"
         "$root/patches/seppia-context-integrity.patch" "$here/seppia-budget.patch"
         "$root/patches/seppia-loop-guard.patch")
if [[ ! -s "$ref.tar.gz" ]]; then
    curl -fsSL --retry 3 --connect-timeout 20 --max-time 300 \
        "https://codeload.github.com/timoncool/seppia/tar.gz/$ref" -o "$ref.tar.gz.part"
    printf '%s  %s\n' "$archive_hash" "$ref.tar.gz.part" | sha256sum -c -
    mv "$ref.tar.gz.part" "$ref.tar.gz"
fi
printf '%s  %s\n' "$archive_hash" "$ref.tar.gz" | sha256sum -c -
key=$(sha256sum "${patches[@]}" | sha256sum | cut -c1-16)
src="$cache/seppia-$ref-$key"
if [[ ! -d "$src" ]]; then
    stage=$(mktemp -d "$cache/source.XXXXXXXX")
    tar -xzf "$ref.tar.gz" -C "$stage" --strip-components=1
    for patch in "${patches[@]}"; do
        (cd "$stage" && git apply --no-index "$patch")
    done
    mv "$stage" "$src"
fi
if [[ ${1:-} == source ]]; then echo "$src"; exit 0; fi
"$cuda/bin/nvcc" --version | grep 'release 12.8,'
build="$src-build-sm$arch"
cmake -S "$src" -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_CUDA_COMPILER="$cuda/bin/nvcc" -DCMAKE_CUDA_ARCHITECTURES="$arch" \
    -DCMAKE_EXE_LINKER_FLAGS="-static-libstdc++ -static-libgcc" \
    -DSEPPIA_ENABLE_CUDA=ON -DSEPPIA_BUILD_CLI=ON -DSEPPIA_BUILD_TESTS=ON
cmake --build "$build" --parallel "${JOBS:-2}" --target seppia \
    test_text_grammar test_tool_loop test_text_stream test_serve_stats_http
ctest --test-dir "$build" -R '^(text_grammar|tool_loop|text_stream|serve_stats_http)$' \
    --no-tests=error --output-on-failure
name=seppia-sm$arch
install -m 755 "$build/seppia" "$cache/$name.tmp"
mv "$cache/$name.tmp" "$cache/$name"
sha256sum "$name" > "$name.sha256"
"./$name" --version
