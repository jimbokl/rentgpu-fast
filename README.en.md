# RentGPU Fast

Run Qwen4 35B with a 204,800-token context on a rented RTX 4090, from BB on a Mac. The plugin selects Teraferma or Vast.ai instances, prepares the model, opens a local OpenAI-compatible endpoint over SSH, and stops the rental after ten idle minutes. Chats stay in BB.

## First run

On macOS, install BB with your chosen harness, Node.js with npm, and Python 3.9 or later. Make sure `bb`, `npm`, and `python3` are available in your terminal. A funded rental account is needed when you start a GPU.

```bash
git clone https://github.com/jimbokl/rentgpu-fast.git
cd rentgpu-fast
./install.sh
```

1. Register the displayed SSH public key in your rental account.
2. Open **RentGPU Fast** in BB, select **Провайдер аренды**, and save the provider's API key.
3. Use **Видеокарта** and **Контекстное окно** next to the engine picker. Strata offers RTX 3090, 4090 and 5090. Seppia uses RTX 4090. Both engines offer 32K, 64K, 128K and 200K. Strata also offers an experimental 1M option with KV streaming. In **Настройки модели**, choose the output cap, default temperature and DFlash2 setting. Click **Проверить цену** to check the balance, local setup, and current price before renting.
4. Click **Запустить сервер и начать работать**. Once the panel reports readiness, select **Qwen4 35B · RentGPU Fast** in Pi.
5. Click **Остановить сервер** to stop. The panel shows elapsed billed time, usage, and the idle countdown.

Use **План спринтов** to set work time, setup time, and sessions per week. The quote ranks offers by GPU and disk for the planned session, including transfer for about 30.88 GB of model weights at every cold start. Enabling DFlash2 adds 0.79 GB of draft weights. The monthly estimate uses 52 weeks per year. Additional downloads may cost extra. The plugin rechecks the catalog and first-hour budget on start. To check the price from a terminal, run `bb plugin rpc call tera-qwen-slot preflight --json`. The local API is `http://127.0.0.1:18098/v1` during a rental.

Before adding account credentials, click **Сравнить провайдеров** to compare Teraferma and Vast.ai offers in rubles. Set your effective exchange rate, including funding fees, in **План спринтов**. The terminal equivalent is `bb plugin rpc call tera-qwen-slot compare_providers --json`.

The Vast.ai public catalog quotes in USD without an API key. The stop button deletes the instance created by RentGPU Fast and its temporary disk. We verified a paid RTX 4090 launch, a streamed response through the BB endpoint with Strata at 200K, and confirmed instance deletion. [GPU acceptance](benchmarks/ACCEPTANCE.md) · [Vast.ai API](https://vast.ai/developers/api)

To use **Microsoft Freehand · RentGPU Fast**, run `./install-freehand.sh` with `uv` installed. For **OpenCode · RentGPU Fast**, run `./install-opencode.sh`. Select the harness from the provider and model picker in a new BB chat. Both harnesses connect to the same loopback endpoint via ACP. [Freehand ACP](https://github.com/microsoft/FreeHand/blob/main/docs/acp.md) · [OpenCode ACP](https://opencode.ai/docs/cli/acp/)

For OpenCode Console models such as Muse, select the built-in **opencode** provider in BB. It reads the catalog from your regular OpenCode CLI installation. [OpenCode Console catalog](https://opencode.ai/docs/console/models/)

To check a fresh clone, run `npm ci` and `npm run check` with Node.js 24, npm, and Python 3. This runs TypeScript checks, rental and runtime tests with fixtures, and the benchmark tests without renting a GPU. [Live acceptance checklist](benchmarks/ACCEPTANCE.md)

The rental balance appears at the top of the panel and in its chat tab. It refreshes once on plugin startup and about every 30 seconds during a rental, pausing after two consecutive checks with the same balance. A new rental or a manual refresh that finds a change resumes polling. The panel reads the balance when you click **Обновить**, check the price, or after a confirmed stop. It also shows decode speed, time to first token, API-reported input and output tokens, request counts, provider-reported rental and transfer charges, and GPU power, utilization, temperature and VRAM. GPU energy is estimated over intervals with readings. [NVIDIA SMI](https://docs.nvidia.com/deploy/nvidia-smi/)

After a confirmed stop, **Последняя аренда** shows setup time, time to the first completed response, and reported tokens. For Vast.ai, click **Обновить списания** to retrieve itemized charges for the instance. The record includes the latest successful check time. Run `bb tera-qwen-slot history` to export the last 50 rental records on the Mac. [Vast.ai billing API](https://docs.vast.ai/api-reference/billing/show-charges)

On the same RTX 4090 at 200K with DFlash2, end-to-end throughput across nine short prompts rose from **305.75 tokens/s with Strata** to **338.95 tokens/s with Seppia**. An exact recall with 195,305 input tokens took 24.02 s on Strata and 14.25 s on Seppia. Both engines passed one of three coding replays. Strata Wide‑64 remains the default while the 2× target on coding replays is investigated. [Benchmark method and results](benchmarks/README.md#парный-замер-на-vastai)
