#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
umask 077
mkdir -p bin model logs
[[ $(uname -m) == x86_64 ]]
[[ $(nvidia-smi --query-gpu=compute_cap --format=csv,noheader) =~ ^(8\.6|8\.9|12\.0)$ ]]
release=https://github.com/ggml-org/llama.cpp/releases/download/b13171
archive=llama-b13171-bin-ubuntu-cuda-12.8-x64.tar.gz
verify() { printf '%s  %s\n' "$2" "$1" | sha256sum --status -c -; }
fetch_runtime() {
    curl -fsSL --retry 3 --connect-timeout 12 --max-time 240 "$release/$1" -o "bin/$1.part"
    verify "bin/$1.part" "$2"
    tar -xzf "bin/$1.part" -C "$3"
    rm -f -- "bin/$1.part"
}
fetch_runtime "$archive" cf3216ad10c759152cefae78fd99ed06c3463a0fbe0ca90d03acf237cf666742 bin
source ./runtime.sh
has_gpu() { "${server[@]}" --list-devices 2>&1 | grep -E 'CUDA0:'; }
if ! has_gpu; then
    mkdir -p bin/cuda
    fetch_runtime "cudart-$archive" ae71fc04fd352174d58f64280ffec8fef0b082e78abab54cf32b711581878699 bin/cuda
    find "$PWD/bin/cuda" -mindepth 2 -name '*.so*' -exec ln -sf -t "$PWD/bin/cuda" -- {} +
    has_gpu || { echo "llama.cpp не видит GPU" >&2; exit 1; }
fi
url=https://huggingface.co/hakutaku/rosetta-inkling2-mini-GGUF/resolve/e6446de7162cf293109df7b6abe76f31855521fc/rosetta-inkling2-mini-Q5_K_M.gguf
hash=53a55493377ccb99b950be4fb516783576675c0fd994a600823baedb31b58cae
if ! [[ -s model/rosetta.gguf ]] || ! verify model/rosetta.gguf "$hash"; then
    python3 ./range-download.py "$url" model/rosetta.gguf.part 19906436256
    verify model/rosetta.gguf.part "$hash"
    mv -f -- model/rosetta.gguf.part model/rosetta.gguf
fi
