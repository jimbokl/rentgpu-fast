#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
drafting=${1:-dflash2}
case "$drafting" in dflash2|off) ;; *) exit 2 ;; esac
case "${2:-legacy}" in
    legacy) runtime_release=v0.1.0; runtime_manifest=runtime.sha256 ;;
    context) runtime_release=seppia-astra-s4-cuda128-v1; runtime_manifest=runtime-context.sha256 ;;
    *) exit 2 ;;
esac
mkdir -p model/UD-Q3_K_XL logs bin
weight_downloader=seppia
source ./shared-weights.sh

verify() { printf '%s  %s\n' "$2" "$1" | sha256sum --status -c -; }
fetch() {
    local url=$1 file=$2 hash=$3 bytes=${4:-}
    if [[ -f "$file" ]] && verify "$file" "$hash"; then return; fi
    local part="$file.part"
    if [[ -n "$bytes" ]]; then
        timeout 19m python3 ./range-download.py "$url" "$part" "$bytes" || return
    else
        curl --fail --silent --show-error --location --retry 4 --retry-delay 2 \
            --connect-timeout 12 --speed-limit 32768 --speed-time 45 --max-time 150 \
            --output "$part" "$url" || return
    fi
    verify "$part" "$hash" || { printf 'Ошибка SHA-256: %s\n' "$file" >&2; unlink -- "$part"; return 1; }
    mv -f -- "$part" "$file" || return
    printf 'Проверен %s\n' "$file"
}

runtime() {
    local archive="seppia-sm${arch/./}-linux-x86_64.gz"
    if [[ ! -s "$archive" ]] || ! sha256sum --status -c "$runtime_manifest"; then
        printf 'Загружаем готовую сборку Seppia\n'
        curl -fsSL --retry 4 --retry-delay 2 --connect-timeout 12 --speed-limit 32768 --speed-time 45 --max-time 300 \
            "https://github.com/jimbokl/rentgpu-fast/releases/download/$runtime_release/$archive" -o "$archive.part"
        mv -f -- "$archive.part" "$archive"
    fi
    sha256sum --status -c "$runtime_manifest"
    export LD_LIBRARY_PATH="/usr/local/cuda-12.8/targets/x86_64-linux/lib:${LD_LIBRARY_PATH:-}"
    local binary=bin/seppia
    local deps=(ldd)
    if [[ "$runtime_manifest" != runtime.sha256 ]]; then
        source ./runtime-compat.sh
        use_container_cuda
        if runtime_compat_required; then
            prepare_runtime_compat
            local lib="$PWD/bin/noble-runtime/usr/lib/x86_64-linux-gnu"
            binary=bin/seppia.elf
            deps=("$lib/ld-linux-x86-64.so.2" --library-path "$lib:$LD_LIBRARY_PATH" --list)
        fi
    fi
    gzip -dc "$archive" > "$binary.part"
    chmod 755 "$binary.part"
    mv -f -- "$binary.part" "$binary"
    if [[ "$binary" != bin/seppia ]]; then write_compat_launcher; fi
    local linked
    linked=$("${deps[@]}" "$binary" 2>&1) || true
    if [[ "$linked" == *"not found"* || "$linked" == *"cannot open shared object file"* ]]; then
        . /etc/os-release
        local distro="ubuntu${VERSION_ID//./}"
        curl -fsSL --retry 3 --connect-timeout 15 --max-time 60 \
            "https://developer.download.nvidia.com/compute/cuda/repos/$distro/x86_64/cuda-keyring_1.1-1_all.deb" \
            -o bin/cuda-keyring.deb
        dpkg -i bin/cuda-keyring.deb
        apt-get update -qq
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends cuda-cudart-12-8 libcublas-12-8
    fi
    bin/seppia --version
}

arch=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader)
if [[ "$arch" == 8.6 && "$runtime_manifest" == runtime-context.sha256 ]]; then
    runtime_manifest=runtime-sm86.sha256
elif [[ "$arch" != 8.9 ]]; then
    printf 'Нужна одна карта SM 8.9 или SM 8.6 для Astra S4, получено %s\n' "$arch" >&2
    exit 1
fi
runtime & runtime_pid=$!
trap 'kill "$runtime_pid" 2>/dev/null || true' EXIT
read -r shard1 shard2 < shard-sizes.txt
fetch_model_shard 1 model/UD-Q3_K_XL "$shard1"
fetch_model_shard 2 model/UD-Q3_K_XL "$shard2"
if [[ "$drafting" == dflash2 ]]; then
    fetch_draft_weights draft
fi
wait "$runtime_pid"
trap - EXIT
printf 'Seppia готова к загрузке модели.\n'
