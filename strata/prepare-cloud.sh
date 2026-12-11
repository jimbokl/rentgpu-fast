#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
drafting=${1:-dflash2}
case "$drafting" in dflash2|off) ;; *) exit 2 ;; esac
mkdir -p logs
exec 9>setup.lock
flock -n 9 || exit 0
if [[ -f .ready ]] && { [[ "$drafting" == off ]] || ! grep -qx off .ready; }; then exit 0; fi
if [[ -f setup.failed ]]; then exit 1; fi
trap 'code=$?; [[ -f setup.failed ]] || printf "%s\n" "$code" > setup.failed' ERR
timeout 35m bash setup-cloud.sh "$drafting"
printf '%s\n' "$drafting" > .ready.part
mv -f -- .ready.part .ready
