#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
drafting=${1:-dflash2}
runtime_profile=${2:-legacy}
case "$drafting" in dflash2|off) ;; *) exit 2 ;; esac
case "$runtime_profile" in legacy|context) ;; *) exit 2 ;; esac
mkdir -p logs
exec 9>setup.lock
flock -n 9 || exit 0
rm -f -- setup.failed
marker=$drafting
if [[ "$runtime_profile" == context ]]; then
    [[ "$drafting" == dflash2 ]] || exit 2
    marker=astra-s4
fi
if [[ -f .ready ]] && grep -qx "$marker" .ready; then exit 0; fi
if timeout 25m bash ./setup-cloud.sh "$drafting" "$runtime_profile"; then
    printf '%s\n' "$marker" > .ready.part
    mv -f -- .ready.part .ready
else
    printf 'Подготовка прервана. Подробности в logs/setup.log.\n' > setup.failed
    exit 1
fi
