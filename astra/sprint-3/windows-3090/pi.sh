#!/usr/bin/env bash
# Replay against the original Sprint 3 proxy, independent of newer defaults.
set -Eeuo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
sprint=$(cd "$here/.." && pwd)
out=${1:?pass the run directory or --check}
[[ "$(pi --version)" == "1.10.0" ]] || { echo "Use Pi 1.10.0" >&2; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)'
proxy=$(mktemp -d)
trap 'rm -rf -- "$proxy"' EXIT
git -C "$root" archive 15a6e98616962d67771650827d028598e357d5a5 generation.ts model-proxy.ts inference.ts tool-loop.ts | tar -x -C "$proxy"
(
    cd "$proxy"
    git apply --no-index "$here/proxy-budget.patch"
    sha256sum -c - <<'HASH'
832596a3d310c29b9baee8cbb02e5cc5d7e30105f6bf41f376f2f0e781432839  generation.ts
269a435808bb933ce65c11ef0a7d4a1110b6bd60cefbfb11f0b56d40c53ab7e0  model-proxy.ts
9048ec177e24fe747d9508ead3375a5de180cf87cc8662ca3801009ba20f46d2  tool-loop.ts
01ba67163011315c58b0ea734b550df116d92f4cac3ee8a648ec3200d4d948e0  inference.ts
HASH
    echo '{"private":true,"type":"module"}' > package.json
    if [[ -d "$root/node_modules/zod" ]]; then
        ln -s "$root/node_modules" node_modules
    else
        npm install --ignore-scripts --no-save --no-audit --no-fund zod@4.6.7
    fi
)
export ASTRA_PROXY_DIR="$proxy" ASTRA_TUNNEL_PORT=8098
if [[ "$out" == --check ]]; then
    cd "$root/astra"
    node --test sprint-1/*.test.mjs sprint-2/*.test.mjs
    exit 0
fi
run_pi() {
    local output="$out/$1.jsonl"
    node "$sprint/pi-live.mjs" "$2" "$sprint/$3.json" | tee "$output"
}
run_pi pi-auto64 auto64 previous
run_pi pi-xhigh xhigh default
run_pi repeat-xhigh xhigh default
run_pi repeat-auto64 auto64 previous
python3 - "$out" <<'PY'
from pathlib import Path
import json, sys
all_ok = True
for name in ("pi-auto64","pi-xhigh","repeat-xhigh","repeat-auto64"):
    rows = [json.loads(line) for line in (Path(sys.argv[1])/(name+".jsonl")).read_text().splitlines()]
    passed = sum(r["ok"] for r in rows)
    print(name, f"{passed}/3", sum(r.get("seconds",0) for r in rows), "s")
    all_ok &= passed == len(rows) == 3
sys.exit(0 if all_ok else 1)
PY
