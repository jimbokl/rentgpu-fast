#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
mkdir -p logs
exec 9>setup.lock
flock -n 9 || exit 0
rm -f -- setup.failed
if [[ -f .ready ]]; then exit 0; fi
if timeout 25m bash ./setup-cloud.sh; then
    touch .ready
else
    printf 'Подготовка прервана. Подробности в logs/setup.log.\n' > setup.failed
    exit 1
fi
