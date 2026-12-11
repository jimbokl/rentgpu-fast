#!/usr/bin/env bash
set -Eeuo pipefail
uv_bin=${RENTGPU_UV:-uv}
command -v "$uv_bin" >/dev/null || { printf 'Для установки Microsoft Freehand нужен uv. Инструкция: https://docs.astral.sh/uv/getting-started/installation/\n' >&2; exit 1; }
state="$HOME/.local/share/rentgpu-fast/freehand"
install -d "$state/bin" "$state/data" "$state/tools" "$state/python"
UV_TOOL_BIN_DIR="$state/bin" UV_TOOL_DIR="$state/tools" UV_PYTHON_INSTALL_DIR="$state/python" \
    "$uv_bin" tool install --managed-python --python 3.12 \
    'git+https://github.com/microsoft/FreeHand.git@67a968330f376e5b3791e2778caf27cd908c5781'
"$state/bin/freehand" acp --help >/dev/null
printf 'Microsoft Freehand установлен. В новом чате BB выберите Microsoft Freehand · RentGPU Fast.\n'
