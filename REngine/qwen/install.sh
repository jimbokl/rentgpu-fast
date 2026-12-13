#!/usr/bin/env bash
# Install beside S4 and register for the next RETEST/REngine launch.
set -euo pipefail
umask 077
runtime=/opt/astra-3090/runtime
active=/opt/retest-qwen/active
stock=$runtime/start-s4.sh
threads=${RENGINE_PLE_THREADS:-}
quantum=${RENGINE_QUANTUM_MS:-0}
if [[ ! "$quantum" =~ ^(0|[1-9][0-9]{2,4})$ ]] || (( quantum > 30000 )); then
    echo 'RENGINE_QUANTUM_MS must be 0 (FIFO) or 100..30000' >&2
    exit 2
fi
if [[ -n "$threads" && ! "$threads" =~ ^([1-9]|[12][0-9]|3[0-2])$ ]]; then
    echo 'RENGINE_PLE_THREADS must be between 1 and 32' >&2
    exit 2
fi
if [[ $# != 1 || ! -x "$1" || ! -f "$1" ]]; then
    echo 'Pass the path to the built seppia executable' >&2
    exit 2
fi
[[ -f "$stock" && $(grep -c '^exec \./multi-build/seppia-multi serve ' "$stock") == 1 ]] || {
    echo 'Unsupported Astra S4 launcher' >&2
    exit 1
}
mkdir -p "$active"
[[ -O "$active" && ! -L "$active" && ! -L "$active/start.sh" ]]
if [[ -f "$active/start.sh" ]] && ! grep -q '^exec /opt/retest-qwen/active/.*seppia-multi serve ' "$active/start.sh"; then
    echo 'Existing launcher was not installed by REngine' >&2
    exit 1
fi
hash=$(sha256sum <"$1" | cut -d' ' -f1)
exe=$active/$hash/seppia-multi
mkdir -p "$active/$hash"
if [[ ! -f "$exe" ]]; then
    install -m 700 -- "$1" "$exe"
fi
[[ $(sha256sum <"$exe" | cut -d' ' -f1) == "$hash" ]]
tmp=$(mktemp "$active/.start.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
{
    if [[ -n "$threads" ]]; then
        grep -aFq RENGINE_PLE_THREADS "$exe" || { echo "Build with QWEN_PLE=1" >&2; exit 2; }
        sed "1a export RENGINE_PLE_THREADS=$threads" "$stock"
    else
        cat "$stock"
    fi
} | {
    if (( quantum )); then
        grep -aFq RENGINE_QUANTUM_MS "$exe" || { echo "Build with QWEN_QUEUE=1" >&2; exit 2; }
        sed "1a export RENGINE_QUANTUM_MS=$quantum"
    else
        sed '1a unset RENGINE_QUANTUM_MS'
    fi
} | sed -e '1a unset RENGINE_QUEUE_DIGEST' \
        -e "s|^exec \./multi-build/seppia-multi serve |exec $exe serve |" >"$tmp"
bash -n "$tmp"
mv -T "$tmp" "$active/start.sh"
echo "Registered $exe for the next launch. Running processes are unchanged."
