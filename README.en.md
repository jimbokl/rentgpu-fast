# RentGPU Fast

Run Qwen4 35B with a 204,800-token context on a rented RTX 4090, from BB on a Mac. The plugin selects a Teraferma instance, prepares the model, opens a local OpenAI-compatible endpoint over SSH, and stops the rental after ten idle minutes. Chats stay in BB.

## First run

Install BB with Pi and Node.js with npm. Verify your Teraferma account and add funds.

```bash
git clone https://github.com/jimbokl/rentgpu-fast.git
cd rentgpu-fast
./install.sh
```

1. Register the displayed SSH public key in your Teraferma account.
2. Open **RentGPU Fast** in BB and save your Teraferma API token.
3. Click **Запустить сервер и начать работать** to start a rental. Once the panel reports readiness, select **Qwen4 35B · RentGPU Fast · 200K** in Pi.
4. Click **Остановить сервер** to stop. The panel shows elapsed billed time, usage, and the idle countdown.

Each new instance downloads about 31.5 GB of model and draft weights. Transfer may be billed. The local API is `http://127.0.0.1:18098/v1` during a rental.

Strata Wide‑64 is the default. Seppia is an experimental choice with a prebuilt CUDA 12.8 runtime, an API readiness check and protection against repeated tool calls. The benchmark measured 342.2 tokens/s across nine short requests and about 592 tokens/s on new code. Quality regressions in working prompts still need investigation before switching the default. [Benchmarks](benchmarks/README.md) · [Release](https://github.com/jimbokl/rentgpu-fast/releases/tag/v0.1.0)
