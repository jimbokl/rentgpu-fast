#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
[[ ${1:-off} == off ]] || exit 2
mkdir -p logs
exec 9>setup.lock
flock -n 9 || exit 0
if [[ -f .ready ]] && grep -qx rosetta-b13171 .ready; then exit 0; fi
if timeout 25m bash ./setup-cloud.sh; then
    printf 'rosetta-b13171\n' > .ready.part
    mv -f -- .ready.part .ready
else
    printf 'Подготовка Rosetta прервана. См. logs/setup.log.\n' > setup.failed
    exit 1
fi
