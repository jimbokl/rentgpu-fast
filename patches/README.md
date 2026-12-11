# Rebuild the Seppia runtime

The release binary targets Linux x86-64 and NVIDIA SM 8.9. It was built with CUDA Toolkit 12.8 from the `timoncool/seppia` `v0.5.0-tc.1` fork, revision `a24f3951b48bfc418233e78616c1cb8b9385c7e1`. The fork reads the IQ3_S expert tensors in the model used by RentGPU Fast. [Seppia fork](https://github.com/timoncool/seppia/tree/a24f3951b48bfc418233e78616c1cb8b9385c7e1)

```bash
git clone https://github.com/timoncool/seppia.git seppia
git -C seppia checkout a24f3951b48bfc418233e78616c1cb8b9385c7e1
git -C seppia apply "$PWD/patches/seppia-cuda128-build.patch" "$PWD/patches/seppia-bb.patch"
git -C seppia apply "$PWD/patches/seppia-context-integrity.patch"
cmake -S seppia -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CUDA_COMPILER=/usr/local/cuda-12.8/bin/nvcc -DCMAKE_CUDA_ARCHITECTURES=89 \
  -DSEPPIA_ENABLE_CUDA=ON -DSEPPIA_BUILD_CLI=ON -DSEPPIA_BUILD_TESTS=ON
cmake --build build --parallel 8 --target seppia test_tool_loop test_serve_stats_http test_text_stream
ctest --test-dir build -R '^(tool_loop|serve_stats_http|text_stream)$' --output-on-failure
gzip -1c build/seppia > seppia-sm89-linux-x86_64.gz
sha256sum seppia-sm89-linux-x86_64.gz
```

`seppia-cuda128-build.patch` passes both template tags by value to a single generic lambda so NVCC does not treat the outer capture as a reference type. `seppia-bb.patch` exposes model readiness and prevents repeated tool calls with unchanged results from keeping one turn alive indefinitely. The guard checks the current user turn, replans on repeated steps and returns `finish_reason: stop` after four repetitions or four iterations of a two-step cycle. Set `SEPPIA_STOP_TOOL_LOOPS=0` when intentionally testing repeated polling inside one turn.

`seppia-context-integrity.patch` limits replanning to the earlier occurrence of the latest repeated call and its result. It preserves previous turns, unrelated calls, and any visible text accompanying the removed call. The loop detector counts repeats across assistant messages so a single parallel batch can complete. The ChatML parser also preserves indentation on the first nonblank line of an answer in both regular and streamed responses.

Run the same targeted tests on macOS or Linux without CUDA after applying the three patches.

```bash
cmake -S seppia -B build-cpu -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DSEPPIA_ENABLE_CUDA=OFF -DSEPPIA_BUILD_CLI=OFF -DSEPPIA_BUILD_TESTS=ON
cmake --build build-cpu --parallel 4 --target test_tool_loop test_serve_stats_http test_text_stream
ctest --test-dir build-cpu -R '^(tool_loop|serve_stats_http|text_stream)$' --output-on-failure
```

The **Seppia · DFlash2** profile pins the build with this patch and verifies the archive against `cloud/runtime-context.sha256`. RentGPU Fast adds a recovery hint to the latest tool result when the proxy detects repeated calls with unchanged results. This gives the model another chance to finish the task using different calls. The build targets Linux x86-64, SM 8.9 and CUDA 12.8 with glibc 2.38 or newer. On Ubuntu 22.04 the setup extracts the pinned Ubuntu 24.04 runtime packages into the engine directory and verifies their checksums before using them for Seppia. [Pinned build](https://github.com/jimbokl/rentgpu-fast/releases/tag/seppia-context-cuda128-v1)

Seppia and the changes to it are subject to the included Business Source License 1.1. [Seppia license](SEPPIA-LICENSE) · [Third-party notices](SEPPIA-THIRD-PARTY-NOTICES.txt)
