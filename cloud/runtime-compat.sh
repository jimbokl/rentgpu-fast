# Use the Ubuntu 24.04 runtime for the tested CUDA binary on older Linux hosts.
use_container_cuda() {
    local dir
    for dir in /opt/conda/lib/python*/site-packages/nvidia/{cublas,cuda_runtime}/lib; do
        if [[ -d "$dir" ]]; then export LD_LIBRARY_PATH="${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}$dir"; fi
    done
}

prepare_runtime_compat() (
    local store="$PWD/bin/noble-runtime"
    local lib="$store/usr/lib/x86_64-linux-gnu"
    if [[ -x "$lib/ld-linux-x86-64.so.2" ]]; then exit 0; fi
    local stage package hash
    stage=$(mktemp -d "$PWD/bin/noble.XXXXXX") || exit
    trap 'rm -rf -- "$stage"' EXIT
    mkdir -p "$stage/root" || exit
    while read -r hash package; do
        curl -fsSL --retry 3 --connect-timeout 12 --max-time 90 \
            "https://archive.ubuntu.com/ubuntu/$package" -o "$stage/package.deb" || exit
        printf '%s  %s\n' "$hash" "$stage/package.deb" | sha256sum --status -c - || exit
        dpkg-deb -x "$stage/package.deb" "$stage/root" || exit
    done <<'PACKAGES'
e6fe66bfd5bbb40043020611458689937464965f928832128bb952deb6c4e37f pool/main/g/glibc/libc6_2.39-0ubuntu8.13_amd64.deb
aa7fadbe33b78bcf99885318040601c550c208929565b179891d9a3cc2aa68cd pool/main/g/gcc-14/libgcc-s1_14.2.0-4ubuntu2~24.04.1_amd64.deb
a51f8de7829211db961a31f02158058ad1a95f92ac6d0a5dff6350e2821c54c0 pool/main/g/gcc-14/libstdc++6_14.2.0-4ubuntu2~24.04.1_amd64.deb
PACKAGES
    test -x "$stage/root/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2" || exit
    mv -T -- "$stage/root" "$store"
)

runtime_compat_required() {
    local line libc
    line=$(getconf GNU_LIBC_VERSION) || return
    libc=${line#glibc }
    dpkg --compare-versions "$libc" lt 2.38
}

write_compat_launcher() {
    cat > bin/seppia.part <<'LAUNCHER'
#!/usr/bin/env bash
set -Eeuo pipefail
dir=$(cd -- "$(dirname -- "$0")" && pwd)
lib="$dir/noble-runtime/usr/lib/x86_64-linux-gnu"
exec "$lib/ld-linux-x86-64.so.2" --library-path "$lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$dir/seppia.elf" "$@"
LAUNCHER
    chmod 755 bin/seppia.part
    mv -f -- bin/seppia.part bin/seppia
}
