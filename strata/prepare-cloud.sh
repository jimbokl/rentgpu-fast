#!/usr/bin/env bash
set -Eeuo pipefail
cd /workspace/qwen4-strata
mkdir -p logs
exec 9>/tmp/tera-qwen-prepare.lock
flock -n 9 || exit 0
if [[ -f .ready ]]; then exit 0; fi
if [[ -f setup.failed ]]; then exit 1; fi
trap 'printf "%s\n" "$?" > setup.failed' ERR
timeout 35m bash setup-cloud.sh
: > .ready
