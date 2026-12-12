#!/usr/bin/env bash
# Install beside S4 and register for the next RETEST/REngine launch.
set -euo pipefail
umask 077
runtime=/opt/astra-3090/runtime
active=/opt/retest-qwen/active
stock=$runtime/start-s4.sh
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
sed "s|^exec \./multi-build/seppia-multi serve |exec $exe serve |" "$stock" >"$tmp"
bash -n "$tmp"
mv -T "$tmp" "$active/start.sh"
echo "Registered $exe for the next launch. Running processes are unchanged."
