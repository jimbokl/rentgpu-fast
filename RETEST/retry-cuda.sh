#!/usr/bin/env bash
# Retry only transient WSL CUDA context creation errors, before any requests.
set -eu
cd "$(dirname "$0")"
case "$1" in
    rosetta) shift; cmd=(bash engine.sh serve "$@");;
    qwen) cmd=(bash "$2");;
    *) exit 2;;
esac
for attempt in {1..5}; do
    start=$SECONDS
    if "${cmd[@]}"; then exit 0; else status=$?; fi
    if (( SECONDS - start > 10 )); then exit "$status"; fi
    if [[ "${cmd[1]}" == engine.sh ]]; then
        log=cache/engine.log
    else
        runs="$(dirname "${cmd[1]}")/runs"
        if [[ "${cmd[1]}" == /opt/retest-qwen/active/start.sh ]]; then
            runs=/opt/astra-3090/runtime/runs
        fi
        log=$(ls -dt "$runs"/*-serve-s4-*/server.log 2>/dev/null | head -1)
    fi
    [[ -s "$log" ]] && grep -qE 'cudaSetDevice.*cudaErrorDevicesUnavailable' "$log" || exit "$status"
    if pgrep -x seppia-multi >/dev/null || pgrep -x seppia >/dev/null; then exit "$status"; fi
    echo "WSL CUDA busy during initialization (attempt $attempt)" >&2
    sleep 1
done
exit "$status"
