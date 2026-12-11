#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
context=${1:-204800}
drafting=${2:-dflash2}
retry=${3:-}
case "$context" in 32768|65536|131072|204800|409600|1048576) ;; *) exit 2 ;; esac
case "$drafting" in dflash2|off) ;; *) exit 2 ;; esac
case "$retry" in ""|retry) ;; *) exit 2 ;; esac
mkdir -p logs state cache/wide64-200k-spill
if curl -fsS --max-time 2 http://127.0.0.1:8098/health >/dev/null; then
  curl -fsS http://127.0.0.1:8098/health
  exit 0
fi
test -x bin/strata && test -f control/strata.py || { echo "Saved /workspace is missing a component of Strata" >&2; exit 1; }
if [[ "$drafting" == dflash2 ]]; then test -f dflash-trial/df2-qwen4.pack || exit 1; fi
exec 9>state/serve.lock
flock -n 9 || exit 0
if [[ -f serve.failed ]]; then
  if [[ "$retry" != retry ]]; then cat serve.failed >&2; exit 1; fi
  rm -f -- serve.failed
fi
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
"$python" - "$context" "$drafting" <<'PY'
import json
from pathlib import Path
import sys

profile = json.loads(Path("profile.json").read_text())
template_root = "/workspace/qwen4-strata/"
local_root = str(Path.cwd().resolve()) + "/"

def local_path(value):
    return local_root + value[len(template_root):] if value.startswith(template_root) else value

for key in ("exe", "tokenizer", "log"):
    if key in profile:
        profile[key] = local_path(profile[key])
if profile.get("dflash2", {}).get("pack"):
    profile["dflash2"]["pack"] = local_path(profile["dflash2"]["pack"])
args = profile["args"] = [local_path(value) for value in profile["args"]]
args[args.index("--max-context") + 1] = sys.argv[1]
if sys.argv[1] == "1048576":
    args[args.index("--kv-resident") + 1] = "65536"
profile["drafting"] = sys.argv[2]
Path("state/active-profile.json").write_text(json.dumps(profile))
PY
nohup bash -c '
  code=0
  "$@" || code=$?
  printf "Strata остановилась (код %d). Подробности в logs/control.log.\n" "$code" > serve.failed
  exit "$code"
' strata-launch "$python" control/strata.py serve --profile "$PWD/state/active-profile.json" --offline >> logs/control.log 2>&1 < /dev/null &
echo "$!" > state/cloud-control.pid
