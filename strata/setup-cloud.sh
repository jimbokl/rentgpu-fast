#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
root="$PWD"
drafting=${1:-dflash2}
case "$drafting" in dflash2|off) ;; *) exit 2 ;; esac
revision=6ce175a499e5a9d93d01f63e033b38f717b15391
control_tag=v0.2.28
model_revision=d1875049ba9425a0ba3f5bedda092bf4e8c743a1
model_root="https://huggingface.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/resolve/$model_revision/UD-Q3_K_XL"
draft_root="https://huggingface.co/RadixArk/Qwen4-35B-A3B-Dflash2/resolve/162f0a55c9d0649a91eaf7d4514df15f6c5c95c8"
model_dir=model/UD-Q3_K_XL
shard=Qwen4-35B-A3B-abliterated-UD-Q3_K_XL
trunk=qwen4-abliterated-q3-trunk40.gguf
mkdir -p "$model_dir" build bin cache/wide64-200k-spill control logs state
log(){ printf '[%s] %s\n' "$(date -u +%T)" "$*"; }
verify(){ echo "$2  $1" | sha256sum --status -c -; }
device=$(nvidia-smi --query-gpu=compute_cap,memory.total,memory.free,driver_version --format=csv,noheader,nounits)
arch=$(printf '%s\n' "$device" | head -n1 | cut -d, -f1 | tr -d '.\r ')
[[ "$arch" =~ ^[0-9]{2,3}$ ]] || { log 'Не удалось определить CUDA compute capability. Скачивание весов отменено.'; exit 1; }
log "Перед скачиванием (compute_cap, VRAM total/free MiB, driver): $device"
if [[ -r /proc/meminfo ]]; then awk '/^(MemAvailable|SwapTotal|SwapFree):/ { print }' /proc/meminfo; fi
for resource in memory.max memory.current memory.swap.max; do
  if [[ -r "/sys/fs/cgroup/$resource" ]]; then printf '%s: %s\n' "$resource" "$(cat "/sys/fs/cgroup/$resource")"; fi
done
fetch(){
  local url="$1" file="$2" hash="$3"
  if [[ -f "$file" ]] && verify "$file" "$hash"; then return; fi
  local temp="$file.part"
  log "Downloading $file"
  curl -fsSL --retry 4 --retry-delay 2 --connect-timeout 15 --speed-limit 32768 --speed-time 45 -C - -o "$temp" "$url"
  verify "$temp" "$hash" || { log "SHA-256 mismatch: $temp"; return 1; }
  mv "$temp" "$file"
  log "Verified $file"
}
(
  fetch "$model_root/$shard-00001-of-00002.gguf" "$model_dir/$shard-00001-of-00002.gguf" bf31f8e2b48fc6776471413c2d23ce49f23de60d65439616440051ebdafd6d4e
)& a=$!
(
  fetch "$model_root/$shard-00002-of-00002.gguf" "$model_dir/$shard-00002-of-00002.gguf" 419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4
)& b=$!
(
  if [[ "$drafting" == dflash2 ]]; then
    mkdir -p dflash-trial/radixark
    fetch "$draft_root/model.safetensors" dflash-trial/radixark/model.safetensors 50dd263ecee4e8e8ec26c1a7c3d3b9630450305483c35cad2f4b60cb7ad3dc9d
    fetch "$draft_root/config.json" dflash-trial/radixark/config.json 62812584d0cb5a1824a8141d7996cd546a97df952fe785a8e6e0c07e96a0801f
  fi
)& d=$!
(
  archive=strata-control-0.1.75.2-linux-x86_64.tar.gz
  fetch "https://github.com/Niko1221/Strata/releases/download/$control_tag/$archive" "$archive" f642c09664d6fc4fb8cfea597d933537c5cfc0626ac410881b36f1399ae4998b
  tar -xzf "$archive" -C control
  test -f control/strata.py
)& c=$!
# Conversion tools must come from the release documented with this profile.
(
  fetch_code(){
    if [[ ! -d "$1/.git" ]]; then git init -q "$1"; fi
    git -C "$1" fetch -q --depth 1 https://github.com/Niko1221/Strata.git "$2"
    git -C "$1" checkout -q --detach FETCH_HEAD
  }
  fetch_code conversion "$control_tag"
)& g=$!
(
  if [[ ! -f "source/.extracted-$revision" ]]; then
    archive=tera-wide64-source.tar.gz
    fetch "https://codeload.github.com/Niko1221/Strata/tar.gz/$revision" "$archive" 38322e4dbe34ceec92b1b917c0dfbc4fb2b3cea9d548aa6db88b45535e6a0a2d
    mkdir -p source
    tar -xzf "$archive" -C source --strip-components=1
    : > "source/.extracted-$revision"
  fi
  log 'Engine sources ready'
)& s=$!
find_nvcc(){
  if [[ -x /usr/local/cuda-12.8/bin/nvcc ]]; then
    printf '%s\n' /usr/local/cuda-12.8/bin/nvcc
    return
  fi
  return 1
}
(
  # Install only build-time tools missing from the provider's image.
  packages=()
  command -v cmake >/dev/null || packages+=(cmake)
  command -v ninja >/dev/null || packages+=(ninja-build)
  command -v g++ >/dev/null || packages+=(g++)
  if ((${#packages[@]})); then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${packages[@]}"
  fi
  if ! nvcc_path=$(find_nvcc); then
    log 'Installing CUDA 12.8 build tools'
    . /etc/os-release
    distro="ubuntu${VERSION_ID//./}"
    curl -fsSL --retry 3 "https://developer.download.nvidia.com/compute/cuda/repos/$distro/x86_64/cuda-keyring_1.1-1_all.deb" -o /tmp/tera-cuda-keyring.deb
    dpkg -i /tmp/tera-cuda-keyring.deb
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends cuda-nvcc-12-8 cuda-cudart-dev-12-8 libcublas-dev-12-8
    nvcc_path=$(find_nvcc)
  fi
)& tools=$!
wait "$s"
wait "$tools"
(
  export LD_LIBRARY_PATH="/usr/local/cuda-12.8/targets/x86_64-linux/lib:${LD_LIBRARY_PATH:-}"
  nvcc_path=$(find_nvcc)
  log "Building exact Wide-64 revision for sm_$arch with $nvcc_path"
  jobs=$(nproc)
  if ((jobs > 8)); then jobs=8; fi
  if ! cmake -S source/engine -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
    "-DCMAKE_CUDA_COMPILER=$nvcc_path" "-DCMAKE_CUDA_ARCHITECTURES=$arch-real" \
    -DSTRATA_ENABLE_CUDA=ON -DSTRATA_NATIVE_EXPERTS=ON -DSTRATA_GEOMETRY=q4_lite \
    -DSTRATA_WINDOW_MAX_T=64 -DSTRATA_BUILD_TESTS=OFF -DSTRATA_BUILD_CONVERSATION_TESTS=OFF \
    -DSTRATA_BUILD_SPLIT=OFF -DSTRATA_BUILD_INKLING=OFF > logs/configure.log 2>&1 ||
    ! cmake --build build --target strata -j "${STRATA_BUILD_JOBS:-$jobs}" > logs/build.log 2>&1; then
    printf 'Ошибка сборки Strata. Подробности в logs/configure.log и logs/build.log.\n' > setup.failed
    exit 1
  fi
  install -m 755 build/strata bin/strata
  mkdir -p bin/lib
  cuda_libs="$(dirname "$(dirname "$(readlink -f "$nvcc_path")")")/targets/x86_64-linux/lib"
  for soname in libcudart.so.12 libcublas.so.12 libcublasLt.so.12; do
    if [[ -r "$cuda_libs/$soname" ]]; then install -m 644 "$cuda_libs/$soname" "bin/lib/$soname"; fi
  done
  export LD_LIBRARY_PATH="$root/bin/lib:$LD_LIBRARY_PATH"
  bin/strata --version
  log 'Engine built'
)& e=$!
wait "$g"
wait "$a"
wait "$b"
wait "$d"
wait "$c"
log 'Preparing weight packs'
python=python3
for p in control/python/bin/python3 control/python/bin/python control/python/python3; do
  if [[ -x "$p" ]]; then python="$p"; break; fi
done
"$python" -c 'import numpy,regex,jinja2,yaml,psutil,requests,PIL' || "$python" -m pip install numpy regex jinja2 pyyaml psutil requests pillow
if [[ ! -f "$trunk" ]] || [[ "$(stat -c %s "$trunk")" != 18873957504 ]]; then
  "$python" conversion/terminal/tools/qwen4_split_gguf.py --gguf "$model_dir/$shard-00001-of-00002.gguf" --out "$trunk"
fi
[[ "$(stat -c %s "$trunk")" == 18873957504 ]]
if [[ ! -f pack-q3-trunk40/dense.bin || ! -d pack-q3-trunk40/tokenizer ]]; then
  "$python" conversion/terminal/tools/iq_pack.py --gguf "$trunk" --out pack-q3-trunk40 --compat-bf16
fi
"$python" conversion/terminal/tools/make_profile.py --no-base --n-layer 40 --n-expert 256 --out expert-profile.bin
verify expert-profile.bin 2d2b771dcf90d3a9d56b0ebb4180717eade94adbf4392308dfe90782040a292c
if [[ "$drafting" == dflash2 ]]; then
  "$python" conversion/terminal/tools/dflash2_pack.py dflash-trial/radixark/model.safetensors dflash-trial/radixark/config.json dflash-trial/df2-qwen4.pack
  verify dflash-trial/df2-qwen4.pack f168caf3e37613a2ac9c2e35fef6ff39ced9df0edd8aa6cdc226fc93a8e7420b
fi
wait "$e"
log 'Setup complete'
