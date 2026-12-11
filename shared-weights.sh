# Sourced by both setup scripts after changing to the engine directory.
model_shard_prefix=Qwen4-35B-A3B-abliterated-UD-Q3_K_XL
model_url=https://huggingface.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/resolve/d1875049ba9425a0ba3f5bedda092bf4e8c743a1/UD-Q3_K_XL
draft_url=https://huggingface.co/RadixArk/Qwen4-35B-A3B-Dflash2/resolve/162f0a55c9d0649a91eaf7d4514df15f6c5c95c8

fetch_weight() (
  local url=$1 file=$2 hash=$3
  shift 3
  local pool="${RENTGPU_WEIGHTS_DIR:-$(dirname -- "$PWD")/.rentgpu-fast-weights}"
  local entry="$pool/$hash"
  local shared="$entry/${file##*/}"
  local incoming="$entry/$weight_downloader/${file##*/}"
  mkdir -p -- "$entry" "${file%/*}"
  exec 8>"$entry/download.lock"
  flock 8 || exit 1

  if [[ -f "$shared" ]] && verify "$shared" "$hash"; then
    printf 'Переиспользуем проверенный файл %s\n' "$file"
  elif [[ -f "$file" ]] && verify "$file" "$hash"; then
    ln -f -- "$file" "$shared"
  else
    mkdir -p -- "${incoming%/*}"
    # Keep partial files from the ranged and sequential downloaders separate.
    if [[ -f "$file.part" && ! -L "$file.part" && ! -e "$incoming.part" ]]; then
      mv -- "$file.part" "$incoming.part"
    fi
    if [[ ! -e "$file.part" || -L "$file.part" ]]; then
      ln -sfn -- "$incoming.part" "$file.part"
    fi
    fetch "$url" "$incoming" "$hash" "$@" || exit 1
    mv -f -- "$incoming" "$shared"
  fi

  if [[ ! "$file" -ef "$shared" ]]; then
    ln -f -- "$shared" "$file"
  fi
  for partial in "$entry/strata/${file##*/}.part" "$entry/seppia/${file##*/}.part"; do
    if [[ -f "$partial" ]]; then unlink -- "$partial"; fi
  done
  if [[ -L "$file.part" && "$(readlink -- "$file.part")" == "$incoming.part" ]]; then
    unlink -- "$file.part"
  fi
)

fetch_model_shard() {
  local number=$1 dir=$2 bytes=${3:-}
  local name hash
  case "$number" in
    1) name="$model_shard_prefix-00001-of-00002.gguf"; hash=bf31f8e2b48fc6776471413c2d23ce49f23de60d65439616440051ebdafd6d4e ;;
    2) name="$model_shard_prefix-00002-of-00002.gguf"; hash=419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4 ;;
    *) return 2 ;;
  esac
  fetch_weight "$model_url/$name" "$dir/$name" "$hash" "$bytes"
}

fetch_draft_weights() {
  local dir=$1
  fetch_weight "$draft_url/model.safetensors" "$dir/model.safetensors" 50dd263ecee4e8e8ec26c1a7c3d3b9630450305483c35cad2f4b60cb7ad3dc9d
  fetch_weight "$draft_url/config.json" "$dir/config.json" 62812584d0cb5a1824a8141d7996cd546a97df952fe785a8e6e0c07e96a0801f
}
