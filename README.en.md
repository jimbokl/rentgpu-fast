# RentGPU Fast

Run Qwen4 35B on a rented GPU from BB on a Mac. The plugin selects Teraferma or Vast.ai instances, prepares the model, opens a local OpenAI-compatible endpoint over SSH, and stops the rental after ten idle minutes. Chats stay in BB.

[ASTRA](astra/README.md) is an optional Pi extension for Seppia with agent instructions, recovery tests and Russian-language replay cases.

## First run

Install BB with your chosen harness and Node.js with npm. Verify your rental account and add funds.

```bash
git clone https://github.com/jimbokl/rentgpu-fast.git
cd rentgpu-fast
./install.sh
```

1. Register the displayed SSH public key in your rental account.
2. Open **RentGPU Fast** in BB, select **Провайдер аренды**, and save the provider's API key.
3. Use **Модель и профиль** to select [Rosetta Q5 for Pi](docs/rosetta.md) with a 32K window for Ghidra text, or choose a Qwen4 engine. **Seppia · DFlash2** supports RTX 3090 and 4090 with 200K, 400K (new default) and 1M windows. Choose the matching Seppia model in Pi. Astra S4 limits reasoning to 3,072 tokens by default and 1,024 during contention. Use **Настройки модели** to disable adaptive requests and set a manual reasoning cap up to 65,536. Existing manual settings take precedence during migration. Seppia generates sequentially and can park prefixes in up to 16 GiB of private shared memory on eligible hosts. Strata supports RTX 3090, 4090 and 5090. Click **Проверить цену** before renting.
4. Click **Запустить сервер и начать работать**. Once the panel reports readiness, select the corresponding Qwen4 or Rosetta model in a new Pi chat.
5. Click **Остановить сервер** to stop. The panel shows elapsed billed time, usage, and the idle countdown.

The **Параллельные запросы агентов** setting limits concurrent model requests to 1, 2, or 3 (the default). Extra requests wait in order. You can change the limit during a rental. [RTX 4090 context and Pi concurrency results](benchmarks/vast-seppia-matrix-2026-12-11.md)

Use **План спринтов** to set work time, setup time, and sessions per week. The quote ranks offers by GPU and disk for the planned session, including transfer for about 30.88 GB of model weights at every cold start. Enabling DFlash2 adds 0.79 GB of draft weights. The monthly estimate uses 52 weeks per year. Additional downloads may cost extra. The plugin rechecks the catalog and first-hour budget on start. To check the price from a terminal, run `bb plugin rpc call tera-qwen-slot preflight --json`. The local API is `http://127.0.0.1:18098/v1` during a rental.

Before adding account credentials, click **Сравнить провайдеров** to compare Teraferma and Vast.ai offers in rubles. Set your effective exchange rate, including funding fees, in **План спринтов**. The terminal equivalent is `bb plugin rpc call tera-qwen-slot compare_providers --json`.

**Host selection.** The optional **Доплата за хост** setting (`hostPremiumPct`, 0–100) defaults to zero. At 0% the plugin ranks hosts tied for the cheapest planned session for your GPU and provider. At 5%, a $2 minimum allows up to $2.10 including disk and download. The premium is limited to the available session balance. The plugin checks the catalog again at launch.

Manual `preferOffer` requests obey the same ceiling. Set `stopAfterPlan` to request termination after setup plus work time from the order, or `maxRentalRub` to reject over-budget sessions and schedule a cost-based cutoff. Both are opt-in. The ruble limit uses the plan exchange rate for Vast. BB can stop active requests and needs connectivity to terminate the rental. Final charges can exceed estimates due to provider latency and extra traffic. Benchmarks have separate limits. Price history and deal scans show market rates.

Within this range the plugin prioritizes VRAM capacity, favors reliability of at least 98%, and compares memory bandwidth, host RAM, PCIe, available power ratings, CPU, storage and network. Similar readings are grouped. **Проверить цену** shows advertised specs and the added cost. Actual throughput and CUDA pinning capacity depend on the machine.

Cloud Seppia S4 now budgets 4–16 GiB for KV snapshots in tmpfs, leaving at least 1 GiB in `/dev/shm` and half the available RAM after accounting for cgroup limits. If memory is tight or unavailable to inspect, the engine manages host parking automatically. Context length is independent of this budget.

S4 uses incremental KV allocation for windows up to 400K when startup VRAM headroom is below 22 GiB. Without telemetry it keeps the fixed allocation. The 1M profile always grows KV on demand.

The Seppia queue admits one request at a time below 2 GiB of available host RAM, accounting for container limits. Below 1 GiB it pauses admissions for up to 25 seconds. Persistent pressure returns HTTP 503 with `memory_pressure` and `Retry-After: 8`. Active responses continue. At 3 GiB or after 25 seconds without fresh telemetry, the selected concurrency limit applies again.

For Seppia Chat Completions the proxy retries a confirmed queue rejection once when the server asks it to wait 1–3 seconds. It never retries a reported GPU fault or a partial stream. A streaming request times out after 120 seconds without traffic, including SSE keep-alives. An oversized prompt returns `context_length_exceeded` with the exact input and window sizes. History is preserved.

Enable **Уведомления о скидках** in RentGPU Fast for a check every hour on the bb server. Run `bb tera-qwen-slot alerts --json` to see the last check. The hourly GPU thresholds are 30 RUB for RTX 3090, 45 for RTX 4090 and 70 for RTX 5090, excluding disk. The second price includes disk and one download for the saved plan. Unsupported cards are priced for Strata. The watch groups matches, ignores catalog outages and never starts rentals. It defaults to off on a new installation.

**Когда дешевле арендовать** and `bb tera-qwen-slot prices --json` use the plugin's SQLite database. Hourly snapshots include all eligible rates regardless of alert thresholds. The report reprices them for the current plan and exchange rate, then compares median cheapest sessions by hour and weekday in Kaliningrad over 56 days. Manual scans and imported lows are kept out of these medians. Empty catalogs count toward availability and failed requests are reported separately.

Click **Найти дешёвые GPU** or run `bb tera-qwen-slot deals` to rank all compatible cards by session cost, including setup time, disk and one model download. Add `--json` for the full results. Each provider and GPU pair has its own median when at least three offers qualify. The panel highlights savings of 10% or more and compares against your previous checks for the same conditions over the past seven days. For more expensive cards, it shows how quickly the card would have to finish the same job to match the cheapest session at that provider. Compare this time with your own benchmark. The scan leaves the rental and saved settings untouched.

The Vast.ai public catalog quotes in USD without an API key. The stop button deletes the instance created by RentGPU Fast and its temporary disk. We verified a paid RTX 4090 launch, a streamed response through the BB endpoint with Strata at 200K, and confirmed instance deletion. [GPU acceptance](benchmarks/ACCEPTANCE.md) · [Vast.ai API](https://vast.ai/developers/api)

To use **Microsoft Freehand · RentGPU Fast**, run `./install-freehand.sh` with `uv` installed. For **OpenCode · RentGPU Fast**, run `./install-opencode.sh`. Select the harness from the provider and model picker in a new BB chat. Both harnesses connect to the same loopback endpoint via ACP. [Freehand ACP](https://github.com/microsoft/FreeHand/blob/main/docs/acp.md) · [OpenCode ACP](https://opencode.ai/docs/cli/acp/)

For OpenCode Console models such as Muse, select the built-in **opencode** provider in BB. It reads the catalog from your regular OpenCode CLI installation. [OpenCode Console catalog](https://opencode.ai/docs/console/models/)

To check a fresh clone, run `npm ci` and `npm run check` with Node.js 24, npm, and Python 3. This runs TypeScript checks, rental and runtime tests with fixtures, and the benchmark tests without renting a GPU. [Live acceptance checklist](benchmarks/ACCEPTANCE.md)

The rental balance appears at the top of the panel and in its chat tab. It refreshes once on plugin startup and about every 30 seconds during a rental, pausing after two consecutive checks with the same balance. A new rental or a manual refresh that finds a change resumes polling. The panel reads the balance when you click **Обновить**, check the price, or after a confirmed stop. It also shows decode speed, time to first token, API-reported input and output tokens, request counts, provider-reported rental and transfer charges, and GPU power, utilization, temperature and VRAM. GPU energy is estimated over intervals with readings. [NVIDIA SMI](https://docs.nvidia.com/deploy/nvidia-smi/)

After a confirmed stop, **Последняя аренда** shows setup time, time to the first completed response, and reported tokens. For Vast.ai, click **Обновить списания** to retrieve itemized charges for the instance. The record includes the latest successful check time. Run `bb tera-qwen-slot history` to export the last 50 rental records on the Mac. [Vast.ai billing API](https://docs.vast.ai/api-reference/billing/show-charges)

Strata Wide‑64 is the default. Seppia is an experimental choice with a prebuilt CUDA 12.8 runtime, an API readiness check and protection against repeated tool calls. The benchmark measured 342.2 tokens/s across nine short requests and about 592 tokens/s on new code. Quality regressions in working prompts still need investigation before switching the default. [Benchmarks](benchmarks/README.md) · [Release](https://github.com/jimbokl/rentgpu-fast/releases/tag/v0.1.0)
