#!/usr/bin/env bash
set -euo pipefail
cd /workspace/qwen4-strata
mkdir -p logs state cache/wide64-200k-spill
if curl -fsS --max-time 2 http://127.0.0.1:8098/health >/dev/null; then
  curl -fsS http://127.0.0.1:8098/health
  exit 0
fi
test -x bin/strata && test -f control/strata.py && test -f dflash-trial/df2-qwen4.pack || { echo "Saved /workspace is missing a component of Strata" >&2; exit 1; }
export STRATA_HOME="$PWD/state"
export LD_LIBRARY_PATH="$PWD/bin/lib:/usr/local/cuda-12.8/lib64:${LD_LIBRARY_PATH:-}"
python=python3
for p in control/python/bin/python3 control/python/bin/python control/python/python3; do
  if [[ -x "$p" ]]; then python="$p"; break; fi
done
if [[ -f state/cloud-control.pid ]]; then
  existing_pid="$(cat state/cloud-control.pid)"
  if [[ "$existing_pid" =~ ^[0-9]+$ ]] && ps -p "$existing_pid" -o args= 2>/dev/null | grep -q "control/strata.py serve"; then
    exit 0
  fi
fi
nohup "$python" control/strata.py serve --profile "$PWD/profile.json" --offline >> logs/control.log 2>&1 < /dev/null &
echo "$!" > state/cloud-control.pid
