#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
command -v npm >/dev/null || { printf 'Для установки OpenCode нужен Node.js с npm.\n' >&2; exit 1; }
state="$HOME/.local/share/rentgpu-fast/opencode"
install -d "$state/runtime"
npm install --prefix "$state/runtime" --no-audit --no-fund opencode-ai@1.19.6
python3 install-model.py
"$state/runtime/node_modules/.bin/opencode" --version
printf 'OpenCode установлен. В новом чате BB выберите OpenCode · RentGPU Fast.\n'
