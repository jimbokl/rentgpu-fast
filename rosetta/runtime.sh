# Sourced from the isolated Rosetta workspace on Linux.
source ./runtime-compat.sh
use_container_cuda
export LD_LIBRARY_PATH="$PWD/bin/llama-b13171:$PWD/bin/cuda:/usr/local/cuda/lib64:/usr/local/cuda-12.8/targets/x86_64-linux/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
server=("$PWD/bin/llama-b13171/llama-server")
if runtime_compat_required; then
    prepare_runtime_compat
    lib="$PWD/bin/noble-runtime/usr/lib/x86_64-linux-gnu"
    server=("$lib/ld-linux-x86-64.so.2" --library-path "$lib:$LD_LIBRARY_PATH" "${server[@]}")
fi
