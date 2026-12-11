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
if [[ -f .ready ]] && { [[ "$drafting" == off ]] || ! grep -qx off .ready; }; then exit 0; fi
if timeout 25m bash ./setup-cloud.sh "$drafting" "$runtime_profile"; then
    printf '%s\n' "$drafting" > .ready.part
    mv -f -- .ready.part .ready
else
    printf 'Подготовка прервана. Подробности в logs/setup.log.\n' > setup.failed
    exit 1
fi
