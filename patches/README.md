# Rebuild the Seppia runtime

The release binary targets Linux x86-64 and NVIDIA SM 8.9. It was built with CUDA Toolkit 12.8 from the `timoncool/seppia` `v0.5.0-tc.1` fork, revision `a24f3951b48bfc418233e78616c1cb8b9385c7e1`. The fork reads the IQ3_S expert tensors in the model used by RentGPU Fast. [Seppia fork](https://github.com/timoncool/seppia/tree/a24f3951b48bfc418233e78616c1cb8b9385c7e1)

```bash
git clone https://github.com/timoncool/seppia.git seppia
git -C seppia checkout a24f3951b48bfc418233e78616c1cb8b9385c7e1
git -C seppia apply "$PWD/patches/seppia-cuda128-build.patch" "$PWD/patches/seppia-bb.patch"
cmake -S seppia -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CUDA_COMPILER=/usr/local/cuda-12.8/bin/nvcc -DCMAKE_CUDA_ARCHITECTURES=89 \
  -DSEPPIA_ENABLE_CUDA=ON -DSEPPIA_BUILD_CLI=ON -DSEPPIA_BUILD_TESTS=ON
cmake --build build --parallel 8 --target seppia test_tool_loop test_serve_stats_http
ctest --test-dir build -R '^(tool_loop|serve_stats_http)$' --output-on-failure
gzip -1c build/seppia > seppia-sm89-linux-x86_64.gz
sha256sum seppia-sm89-linux-x86_64.gz
```

`seppia-cuda128-build.patch` passes both template tags by value to a single generic lambda so NVCC does not treat the outer capture as a reference type. `seppia-bb.patch` exposes model readiness and prevents repeated tool calls with unchanged results from keeping one turn alive indefinitely. The guard checks the current user turn, replans on repeated steps and returns `finish_reason: stop` after four repetitions or four iterations of a two-step cycle. Set `SEPPIA_STOP_TOOL_LOOPS=0` when intentionally testing repeated polling inside one turn.

Seppia and the changes to it are subject to the included Business Source License 1.1. [Seppia license](SEPPIA-LICENSE) · [Third-party notices](SEPPIA-THIRD-PARTY-NOTICES.txt)
