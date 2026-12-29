# Rebuild the Seppia runtime

The Astra S4 binaries target Linux x86-64 and NVIDIA SM 8.6 and 8.9. They were built with CUDA Toolkit 12.8 from the `timoncool/seppia` `v0.5.0-tc.1` fork, revision `a24f3951b48bfc418233e78616c1cb8b9385c7e1`. The fork reads the IQ3_S expert tensors in the model used by RentGPU Fast. [Seppia fork](https://github.com/timoncool/seppia/tree/a24f3951b48bfc418233e78616c1cb8b9385c7e1)

```bash
for arch in 86 89; do
  export ASTRA_HOME="$HOME/.cache/rentgpu-build"
  ASTRA_CUDA_ARCH=$arch bash astra/sprint-3/windows-3090/build.sh
  gzip -n -6 -c "$ASTRA_HOME/seppia-sm$arch" > "seppia-sm$arch-linux-x86_64.gz"
  sha256sum "seppia-sm$arch-linux-x86_64.gz"
done
```

`seppia-cuda128-build.patch` passes both template tags by value to a single generic lambda so NVCC does not treat the outer capture as a reference type. `seppia-bb.patch` exposes model readiness and adds the Chat Completions tool loop guard. `seppia-context-integrity.patch` preserves prior turns and fixes indentation in regular and streamed ChatML responses.

`seppia-loop-guard.patch` runs after the reasoning budget patch and checks all cycle lengths within the current turn. Each assistant batch is one step, with replies matched by call ID. The second identical round gets a single hint. On the third complete round (fourth for a single repeated step), Seppia keeps the latest cycle, omits redundant tool-only batches from the rendered request and asks the model to continue with a different action. JSON and SSE both run normal inference with tools available. Changes to arguments or outputs break the match. Only increasing, same-turn `rengine_progress` markers may bridge a user boundary. Set `SEPPIA_STOP_TOOL_LOOPS=0` for intentional repeat tests.

`seppia-budget.patch` adds a reasoning budget to the chat API. To run the CPU tests without a CUDA build, prepare the same source tree first.

```bash
src=$(bash astra/sprint-3/windows-3090/build.sh source | tail -1)
cmake -S "$src" -B build-cpu -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DSEPPIA_ENABLE_CUDA=OFF -DSEPPIA_BUILD_CLI=OFF -DSEPPIA_BUILD_TESTS=ON
cmake --build build-cpu --parallel 4 --target test_tool_loop test_serve_stats_http test_text_stream test_text_grammar
ctest --test-dir build-cpu -R '^(tool_loop|serve_stats_http|text_stream|text_grammar)$' --output-on-failure
```

The **Seppia · DFlash2** profile pins the build with this patch and verifies the archive against `cloud/runtime-sm86.sha256` (3090) or `cloud/runtime-context.sha256` (4090). RentGPU Fast adds a recovery hint to the latest tool result when the proxy detects repeated calls with unchanged results. This gives the model another chance to finish the task using different calls. Both builds use CUDA 12.8. On Ubuntu 22.04 the setup extracts the pinned Ubuntu 24.04 runtime packages into the engine directory and verifies their checksums before using them for Seppia. [Pinned build](https://github.com/jimbokl/rentgpu-fast/releases/tag/seppia-astra-s4-cuda128-v1)

Seppia and the changes to it are subject to the included Business Source License 1.1. [Seppia license](SEPPIA-LICENSE) · [Third-party notices](SEPPIA-THIRD-PARTY-NOTICES.txt)
