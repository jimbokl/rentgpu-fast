#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
stage_only=false
if [[ ${1:-} == --stage-only ]]; then stage_only=true; shift; fi
[[ $# == 0 ]] || { printf 'Использование: ./install.sh [--stage-only]\n' >&2; exit 2; }
command -v bb >/dev/null || { printf 'Сначала установите BB.\n' >&2; exit 1; }
if ! python_bin=$(python3 -c 'import sys; sys.version_info >= (3, 9) or sys.exit(1); print(sys.executable)' 2>/dev/null) || [[ ! -x "$python_bin" ]]; then
    printf 'Установите Python 3.9 или новее и проверьте команду python3, затем повторите ./install.sh.\n' >&2
    exit 1
fi
if ! "$stage_only" && [[ ! -d node_modules ]]; then
    command -v npm >/dev/null || { printf 'Установите Node.js с npm, затем повторите ./install.sh.\n' >&2; exit 1; }
fi

runtime=seppia-sm89-linux-x86_64.gz
if [[ -s cloud/$runtime ]]; then (cd cloud && shasum -a 256 --status -c runtime.sha256); fi

state="$HOME/.local/share/rentgpu-fast"
install -d "$state/cloud" "$state/strata" "$HOME/.ssh"
install -m 644 install-model.py "$state/install-model.py"
printf '%s\n' "$python_bin" > "$state/python-path"
chmod 700 "$HOME/.ssh"
for file in setup-cloud.sh prepare-cloud.sh start-cloud.sh range-download.py shard-sizes.txt runtime.sha256; do
    install -m 644 "cloud/$file" "$state/cloud/$file"
done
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
    npm ci --no-audit --no-fund
fi
bb plugin build "$root"
"$python_bin" "$state/install-model.py"
bb plugin install --yes "$root"
printf 'Добавьте открытый SSH-ключ в аккаунт провайдера аренды, если его там ещё нет:\n'
cat "$key.pub"
printf '\nОткройте RentGPU Fast в BB, выберите провайдера и нажмите «Проверить цену».\n'
