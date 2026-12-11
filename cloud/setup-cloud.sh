#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
drafting=${1:-dflash2}
case "$drafting" in dflash2|off) ;; *) exit 2 ;; esac
mkdir -p model/UD-Q3_K_XL logs bin

model="https://huggingface.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/resolve/d1875049ba9425a0ba3f5bedda092bf4e8c743a1/UD-Q3_K_XL"
draft="https://huggingface.co/RadixArk/Qwen4-35B-A3B-Dflash2/resolve/162f0a55c9d0649a91eaf7d4514df15f6c5c95c8"
name=Qwen4-35B-A3B-abliterated-UD-Q3_K_XL

verify() { printf '%s  %s\n' "$2" "$1" | sha256sum --status -c -; }
fetch() {
    local url=$1 file=$2 hash=$3 bytes=${4:-}
    if [[ -f "$file" ]] && verify "$file" "$hash"; then return; fi
    local part="$file.part"
    if [[ -n "$bytes" ]]; then
        timeout 19m python3 ./range-download.py "$url" "$part" "$bytes"
    else
        curl --fail --silent --show-error --location --retry 4 --retry-delay 2 \
            --connect-timeout 12 --speed-limit 32768 --speed-time 45 --max-time 150 \
            --output "$part" "$url"
    fi
    verify "$part" "$hash" || { printf 'Ошибка SHA-256: %s\n' "$file" >&2; return 1; }
    mv -f -- "$part" "$file"
    printf 'Проверен %s\n' "$file"
}

runtime() {
    local archive=seppia-sm89-linux-x86_64.gz
    if [[ ! -s "$archive" ]]; then
        printf 'Загружаем готовую сборку Seppia\n'
        curl -fsSL --retry 4 --retry-delay 2 --connect-timeout 12 --speed-limit 32768 --speed-time 45 --max-time 300 \
            "https://github.com/jimbokl/rentgpu-fast/releases/download/v0.1.0/$archive" -o "$archive.part"
        mv -f -- "$archive.part" "$archive"
    fi
    sha256sum --status -c runtime.sha256
    gzip -dc "$archive" > bin/seppia.part
    chmod 755 bin/seppia.part
    mv -f -- bin/seppia.part bin/seppia
    export LD_LIBRARY_PATH="/usr/local/cuda-12.8/targets/x86_64-linux/lib:${LD_LIBRARY_PATH:-}"
    if ldd bin/seppia | grep -q 'not found'; then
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
[[ "$arch" == "8.9" ]] || { printf 'Нужна одна карта SM 8.9, получено %s\n' "$arch" >&2; exit 1; }
runtime & runtime_pid=$!
trap 'kill "$runtime_pid" 2>/dev/null || true' EXIT
read -r shard1 shard2 < shard-sizes.txt
fetch "$model/$name-00001-of-00002.gguf" "model/UD-Q3_K_XL/$name-00001-of-00002.gguf" bf31f8e2b48fc6776471413c2d23ce49f23de60d65439616440051ebdafd6d4e "$shard1"
fetch "$model/$name-00002-of-00002.gguf" "model/UD-Q3_K_XL/$name-00002-of-00002.gguf" 419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4 "$shard2"
if [[ "$drafting" == dflash2 ]]; then
    mkdir -p draft
    fetch "$draft/model.safetensors" draft/model.safetensors 50dd263ecee4e8e8ec26c1a7c3d3b9630450305483c35cad2f4b60cb7ad3dc9d
    fetch "$draft/config.json" draft/config.json 62812584d0cb5a1824a8141d7996cd546a97df952fe785a8e6e0c07e96a0801f
fi
wait "$runtime_pid"
trap - EXIT
printf 'Seppia готова к загрузке модели.\n'
