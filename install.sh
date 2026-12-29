#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
stage_only=false
if [[ ${1:-} == --stage-only ]]; then stage_only=true; shift; fi
[[ $# == 0 ]] || { printf 'Использование: ./install.sh [--stage-only]\n' >&2; exit 2; }
command -v bb >/dev/null || { printf 'Сначала установите BB.\n' >&2; exit 1; }

runtime=seppia-sm89-linux-x86_64.gz
if [[ -s cloud/$runtime ]]; then (cd cloud && shasum -a 256 --status -c runtime.sha256); fi

state="$HOME/.local/share/rentgpu-fast"
install -d "$state/rosetta" "$state/cloud" "$state/strata" "$HOME/.ssh"
install -m 644 install-model.py "$state/install-model.py"
install -m 644 cloud/glm54.py "$state/cloud/glm54.py"
chmod 700 "$HOME/.ssh"
install -m 644 patches/SEPPIA-LICENSE patches/SEPPIA-THIRD-PARTY-NOTICES.txt "$state/cloud/"
for file in setup-cloud.sh prepare-cloud.sh start-cloud.sh range-download.py shard-sizes.txt runtime.sha256 runtime-context.sha256 runtime-sm86.sha256 runtime-compat.sh; do
    install -m 644 "cloud/$file" "$state/cloud/$file"
done
install -m 644 cloud/{runtime-compat.sh,range-download.py} rosetta/{setup-cloud.sh,prepare-cloud.sh,start-cloud.sh,runtime.sh} "$state/rosetta/"
for file in setup-cloud.sh prepare-cloud.sh start-cloud.sh profile.json; do
    install -m 644 "strata/$file" "$state/strata/$file"
done
for engine in cloud strata; do
    install -m 644 shared-weights.sh "$state/$engine/shared-weights.sh"
done

key="$HOME/.ssh/teraferma_qwen4_ed25519"
if [[ ! -s "$key" ]]; then
    ssh-keygen -q -t ed25519 -N '' -C rentgpu-fast -f "$key"
fi
[[ -s "$key.pub" ]] || ssh-keygen -y -f "$key" > "$key.pub"
if "$stage_only"; then
    printf 'Файлы для аренды готовы в %s/cloud\n' "$state"
    exit 0
fi

if [[ ! -d node_modules ]]; then
    command -v npm >/dev/null || { printf 'Установите Node.js с npm, затем повторите ./install.sh.\n' >&2; exit 1; }
    npm ci --no-audit --no-fund
fi
bb plugin build "$root"
bb plugin install --yes "$root"
python3 "$root/install-model.py"
printf 'Добавьте открытый SSH-ключ в аккаунт провайдера аренды, если его там ещё нет:\n'
cat "$key.pub"
printf '\nОткройте RentGPU Fast в BB, выберите провайдера и нажмите «Проверить цену».\n'
