import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { modelPort, modelProxy, tunnelPort } from "./model-proxy.ts";
import { contextWindows, defaultGeneration, generationSchema, supportsContext, withContext, type Generation } from "./generation.ts";
import { emptyInference, gpuSchema, inferenceSchema, readGpu, type Gpu } from "./inference.ts";
import { dashboard, defaultGpu, diskGb, draftBytes, gpuModelSchema, gpuProfiles, supportsGpu, teraferma, template, tokenSettings, weightsBytes, TerafermaError, type Instance } from "./teraferma.ts";

const run = promisify(execFile);
const host = "root@teraferma.io";
const key = `${homedir()}/.ssh/teraferma_qwen4_ed25519`;
const assets = `${homedir()}/.local/share`;
const piConfig = `${assets}/rentgpu-fast/install-model.py`;
const freehandDir = `${assets}/rentgpu-fast/freehand`;
const opencodeDir = `${assets}/rentgpu-fast/opencode`;
const modelId = "qwen4-35b-a3b-abliterated-q3-strata-1m";
const engineSchema = z.enum(["seppia", "strata"]);
const engineFiles = {
  strata: { local: `${assets}/rentgpu-fast/strata`, remote: "/workspace/qwen4-strata", files: ["setup-cloud.sh", "prepare-cloud.sh", "start-cloud.sh", "profile.json"] },
  seppia: { local: `${assets}/rentgpu-fast/cloud`, remote: "/workspace/qwen4-seppia", files: ["setup-cloud.sh", "prepare-cloud.sh", "start-cloud.sh", "range-download.py", "shard-sizes.txt", "runtime.sha256"] },
} as const;
const socket = `${homedir()}/.ssh/tera-qwen-agent.sock`;
const oldSocket = `${homedir()}/.ssh/tera-qwen-control.sock`;
const hour = 3600_000;
const idle = 10 * 60_000;
const healthTimeout = 5000;
const healthFailuresBeforeRecovery = 3;
const setupLimit = 40 * 60_000;
const defaultMinMbps = 1000;
const gigabytes = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const pendingWait = 90_000;
const stopRetryDelay = 30_000;
const balanceInterval = 30_000;
const meterKey = "rental-meter";
const optionsKey = "generation-options";
const gpuModelKey = "gpu-model";
type Drafting = "dflash2" | "off";
const inspectSetup = (remoteDir: string, drafting: Drafting) => `mkdir -p ${remoteDir}/logs
cd ${remoteDir}
if test -f serve.failed; then printf serve-failed
elif test -f setup.failed; then printf failed
elif test -f .ready${drafting === "dflash2" ? " && ! grep -qx off .ready" : ""}; then printf ready
elif test -s setup.pid && kill -0 "$(cat setup.pid)" 2>/dev/null; then
    printf 'preparing '
    find model/UD-Q3_K_XL -maxdepth 1 -type f -name '*.gguf*' -printf '%b\\n' 2>/dev/null | awk '{sum += $1 * 512} END {printf "%.0f", sum}'
else printf missing; fi`;
const beginSetup = (remoteDir: string, drafting: Drafting) => `cd ${remoteDir}
nohup bash prepare-cloud.sh ${drafting} >> logs/setup.log 2>&1 </dev/null &
echo $! > setup.pid`;
const tokenSchema = z.string().trim().regex(/^tf_live_[A-Za-z0-9_-]{12,160}$/);
const rentalSchema = z.object({
  id: z.number().int().positive().optional(), requestedAt: z.number(), billingAt: z.number().optional(),
  rebuild: z.literal(true).optional(), minMbps: z.number().optional(), verified: z.boolean().optional(),
  idleDisabled: z.boolean().optional(), stopping: z.enum(["manual", "idle", "network"]).optional(),
  offerId: z.number().int().positive().optional(), retriedNetwork: z.literal(true).optional(), engine: engineSchema.optional(), failure: z.string().optional(),
  generation: generationSchema.optional(), gpuModel: gpuModelSchema.optional(), stopAttemptedAt: z.number().optional(),
});
type Rental = z.infer<typeof rentalSchema>;
const rebuildSchema = z.object({ rebuild: z.literal(true), engine: engineSchema.optional(), preferOffer: z.number().int().positive().optional(), minMbps: z.number().int().positive().optional() });
const preflightOptions = rebuildSchema.extend({ dflash: z.boolean().optional() });
const preflightSchema = z.object({
  offer: z.object({
    id: z.number(), hourlyRub: z.number(), diskHourlyRub: z.number(), networkMbps: z.number(),
    trafficRate: z.number(), downloadGb: z.number(), downloadRub: z.number(), firstHourRub: z.number(),
    checkedAt: z.number(),
  }).nullable(),
  problem: z.string().nullable(),
});
const metricsSchema = z.object({ decode_tok_s: z.number().nonnegative(), ttft_s: z.number().nonnegative(), generated_tokens: z.number().int().nonnegative() });
const strataMetricsSchema = z.object({ requests: z.array(z.object({
  decode_ms: z.number().nonnegative(), first_engine_token_s: z.number().nonnegative(), engine_generated: z.number().int().nonnegative(),
})) });
const meterSchema = z.object({ id: z.number().int().positive(), inference: inferenceSchema, gpu: gpuSchema.nullable() });
const statusSchema = z.object({
  configured: z.boolean(), invalidToken: z.boolean(), ready: z.boolean(), active: z.number(),
  engine: engineSchema.nullable(), canUseStrata: z.boolean(), metrics: metricsSchema.nullable(), gpuModel: gpuModelSchema,
  generation: generationSchema, inference: inferenceSchema, gpu: gpuSchema.nullable(),
  phase: z.enum(["off", "starting", "restoring", "loading", "ready", "reconnecting", "stopping"]), canStop: z.boolean(), saving: z.boolean(),
  download: z.number().min(0).max(1).nullable(),
  serverId: z.number().nullable(), hourlyRub: z.number().nullable(), costRub: z.number().nullable(), trafficRub: z.number().nullable(),
  balanceRub: z.number().nullable(), balanceCheckedAt: z.number().nullable(), balanceUnavailable: z.boolean(),
  billingAt: z.number().nullable(), billing: z.boolean().nullable(), deadline: z.number().nullable(), idleAt: z.number().nullable(), idleDisabled: z.boolean(),
  message: z.string().nullable(), lastStop: z.enum(["manual", "idle"]).nullable(),
  dashboard: z.string(), tokenSettings: z.string(),
});
export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: statusSchema },
  refresh_balance: { input: z.null(), output: statusSchema },
  configure: { input: tokenSchema, output: statusSchema },
  set_gpu: { input: gpuModelSchema, output: statusSchema },
  set_context: { input: z.literal(contextWindows), output: statusSchema },
  generation: { input: generationSchema, output: statusSchema },
  preflight: { input: z.null().or(preflightOptions), output: preflightSchema },
  start: { input: z.null().or(rebuildSchema), output: statusSchema },
  attach: { input: z.object({ id: z.number().int().positive(), minMbps: z.number().int().positive(), engine: engineSchema.optional() }), output: statusSchema },
  auto_stop: { input: z.boolean(), output: statusSchema },
  stop: { input: z.null(), output: statusSchema },
});

function sshArgs(port: number, serverId?: number) {
  return ["-i", key, "-p", String(port), "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=6", "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3", ...(serverId === undefined ? [] : ["-o", `HostKeyAlias=teraferma-qwen-${serverId}`])];
}
const closeTunnel = (port: number, path = socket) => run("/usr/bin/ssh", [...sshArgs(port), "-S", path, "-O", "exit", host], { timeout: 3500 }).catch(() => undefined);
const tunnelIsRunning = (port: number, signal: AbortSignal) =>
  run("/usr/bin/ssh", [...sshArgs(port), "-S", socket, "-O", "check", host], { timeout: 3500, signal }).then(() => true, () => false);

async function ready(context: number, signal: AbortSignal) {
  try {
    const response = await fetch(`http://127.0.0.1:${tunnelPort}/health`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(healthTimeout)]),
    });
    const health = await response.json();
    return response.ok && health.loaded === true && health.max_context === context && health.model === modelId;
  } catch { return false; }
}

const matching = (srv: Instance) => srv.status !== "stopped" && gpuModelSchema.safeParse(srv.gpu).success && srv.gpu_count === 1 && srv.template === template;
const describe = (error: unknown) => error instanceof Error ? error.message : "Тераферма недоступна.";

export default async function plugin(bb: BbPluginApi) {
  bb.providers.register({
    id: "rentgpu-freehand",
    displayName: "Microsoft Freehand · RentGPU Fast",
    family: "acp",
    icon: "./icons/freehand.svg",
    experimental_bridgeOptions: {
      acpDialect: "acp",
      acpLaunchSpec: {
        displayName: "Microsoft Freehand · RentGPU Fast",
        command: `${freehandDir}/bin/freehand`,
        args: ["--provider", "openai-chat", "--api-base", `http://127.0.0.1:${modelPort}/v1`, "--api-key-env", "RENTGPU_FREEHAND_KEY", "--model", modelId, "acp"],
        env: { FREEHAND_HOME: `${freehandDir}/data`, RENTGPU_FREEHAND_KEY: "local" },
      },
    },
    maintenance: { health: true },
    capabilities: {
      supportsServiceTier: false, supportsNativeUserQuestion: false, fork: "none", supportsManualCompaction: false,
      supportsThreadArchive: false, supportsThreadRename: false, permissionModes: ["full"], reasoningLevels: ["none"],
    },
    composerActions: [],
    models: { scope: "host", fallback: [{ id: "acp-default", displayName: "Qwen4 35B · Freehand",
      description: "Локальная модель на арендной GPU", isDefault: true, defaultReasoningEffort: "none", supportedReasoningEfforts: [{ reasoningEffort: "none", description: "Настройки генерации RentGPU Fast" }] }] },
    strings: {
      signInHint: "Запустите аренду RentGPU Fast. Freehand подключается к локальному API.",
      expiredHint: "Проверьте готовность модели в панели RentGPU Fast.",
      installUrl: "https://github.com/jimbokl/rentgpu-fast#выбор-харнесса",
    },
  });
  bb.providers.register({
    id: "rentgpu-opencode",
    displayName: "OpenCode · RentGPU Fast",
    family: "acp",
    experimental_bridgeOptions: {
      acpDialect: "acp",
      acpLaunchSpec: {
        displayName: "OpenCode · RentGPU Fast",
        command: `${opencodeDir}/runtime/node_modules/.bin/opencode`,
        args: ["acp"],
        env: {
          OPENCODE_CONFIG: `${opencodeDir}/config/opencode.json`,
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          XDG_CONFIG_HOME: `${opencodeDir}/xdg-config`,
          XDG_CACHE_HOME: `${opencodeDir}/cache`,
          XDG_DATA_HOME: `${opencodeDir}/data`,
          XDG_STATE_HOME: `${opencodeDir}/state`,
        },
      },
    },
    maintenance: { health: true },
    capabilities: {
      supportsServiceTier: false, supportsNativeUserQuestion: false, fork: "none", supportsManualCompaction: false,
      supportsThreadArchive: false, supportsThreadRename: false, permissionModes: ["full"], reasoningLevels: ["none"],
    },
    composerActions: [],
    models: { scope: "host", fallback: [{ id: "acp-default", displayName: "Qwen4 35B · OpenCode",
      description: "Модель текущей аренды", isDefault: true, defaultReasoningEffort: "none", supportedReasoningEfforts: [{ reasoningEffort: "none", description: "Настройки генерации RentGPU Fast" }] }] },
    strings: {
      signInHint: "Установите OpenCode через ./install-opencode.sh, затем запустите аренду.",
      expiredHint: "Проверьте готовность модели в панели RentGPU Fast.",
      installUrl: "https://github.com/jimbokl/rentgpu-fast#выбор-харнесса",
    },
  });
  const settings = bb.settings.define({ apiToken: { type: "string", label: "API-токен Терафермы", secret: true } });
  let token = (await settings.get()).apiToken;
  const managed = rentalSchema.safeParse(await bb.storage.kv.get("managed-rental"));
  let rental: Rental | null = managed.success ? managed.data : null;
  let generation = generationSchema.safeParse(await bb.storage.kv.get(optionsKey)).data ?? defaultGeneration;
  let selectedGpu = gpuModelSchema.safeParse(await bb.storage.kv.get(gpuModelKey)).data ?? defaultGpu;
  const canUseStrata = await access(`${engineFiles.strata.local}/profile.json`).then(() => true, () => false);
  const old = z.object({ port: z.number().int().min(1).max(65535), url: z.string() }).safeParse(await bb.storage.kv.get("hour-slot"));
  const oldId = old.success ? /^https:\/\/teraferma\.io\/kabinet\/#server\/(\d{1,12})$/.exec(old.data.url)?.[1] : undefined;
  let legacyId = !managed.success && oldId ? Number(oldId) : null;
  const proxy = modelProxy();
  proxy.setGeneration(rental?.generation ?? (rental ? defaultGeneration : generation));
  const savedMeter = meterSchema.safeParse(await bb.storage.kv.get(meterKey)).data;
  let meter = !rental || savedMeter?.id === rental.id ? savedMeter : undefined;
  let meterId = meter?.id;
  if (meter) proxy.setInference(meter.inference);
  const abort = new AbortController();
  let listening = false;
  let instance: Instance | null = null;
  let previousInstance: Instance | null = null;
  let isReady = false;
  let hasBeenReady = false;
  let message: string | null = null;
  let invalidToken = false;
  let balance: { rub: number; checkedAt: number } | null = null;
  let balanceUnavailable = false;
  let lastBalanceAttempt: number | null = null;
  let unchangedBalancePolls = 0;
  let accountRequest: ReturnType<ReturnType<typeof teraferma>["account"]> | null = null;
  let lastStop: "manual" | "idle" | null = null;
  let tunnelPortNumber: number | null = null;
  let healthFailures = 0;
  let connecting: Promise<void> | null = null;
  let setupMessage: string | null = null;
  let download: number | null = null;
  let metrics: z.infer<typeof metricsSchema> | null = null;
  let lastMetricsAt = 0;
  let gpuMetrics = meter?.gpu ?? null;
  let lastGpuAt = 0;
  let setupFailure: string | null = null;
  let connection: AbortController | null = null;
  let lastConnect = 0;
  let lastAutoStop = 0;
  let lateReminder = false;
  let expiryReminder = false;
  let stayAwake: ChildProcess | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let polling = false;

  function exclusive<T>(job: () => Promise<T>): Promise<T> {
    const result = queue.then(job);
    queue = result.catch(() => undefined);
    return result;
  }
  const store = async (value: Rental | null) => {
    await bb.storage.kv.set("managed-rental", value);
    if (!rental && value) unchangedBalancePolls = 0;
    rental = value;
    proxy.setUnavailable(value?.stopping ? "Тераферма останавливает Qwen4." : value?.verified ? "BB восстанавливает SSH-туннель к Qwen4." : value ? "Qwen4 готовится. Статус запуска виден в панели Терафермы в BB." : "Qwen4 выключена. Запустите сервер в панели Терафермы в BB.");
  };
  const speak = (text: string) => { void run("/usr/bin/say", [text], { timeout: 12000 }).catch(() => undefined); };
  function updatePower(enabled: boolean) {
    if (enabled && !stayAwake && process.platform === "darwin") {
      stayAwake = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
      stayAwake.on("error", () => { stayAwake = null; });
      stayAwake.unref();
    } else if (!enabled && stayAwake) {
      stayAwake.kill();
      stayAwake = null;
    }
  }
  const api = () => {
    if (!token || invalidToken) throw new Error("Добавьте действующий API-токен Терафермы.");
    return teraferma(token, abort.signal);
  };
  function setToken(value: typeof token) {
    if (token !== value) {
      token = value;
      accountRequest = null;
      balance = null;
      balanceUnavailable = false;
      lastBalanceAttempt = null;
      unchangedBalancePolls = 0;
    }
    invalidToken = false;
  }
  function readAccount(isBalancePoll = false) {
    if (accountRequest) return accountRequest;
    const client = api();
    lastBalanceAttempt = Date.now();
    const request = client.account().then(account => {
      if (accountRequest === request) {
        if (balance?.rub !== account.balance_rub) unchangedBalancePolls = 0;
        else if (isBalancePoll) unchangedBalancePolls++;
        balance = { rub: account.balance_rub, checkedAt: Date.now() };
        balanceUnavailable = false;
      }
      return account;
    }, error => {
      if (accountRequest === request) {
        if (isBalancePoll) unchangedBalancePolls = 0;
        if (error instanceof TerafermaError && error.status === 401) invalidToken = true;
        balanceUnavailable = true;
      }
      throw error;
    }).finally(() => { if (accountRequest === request) accountRequest = null; });
    accountRequest = request;
    return request;
  }
  async function refreshBalance(force = false) {
    if (!token || invalidToken || abort.signal.aborted) return;
    if (!force && (unchangedBalancePolls >= 2 || (lastBalanceAttempt !== null && Date.now() - lastBalanceAttempt < balanceInterval))) return;
    await readAccount(!force && Boolean(rental || legacyId)).catch(() => undefined);
  }
  function handleError(error: unknown) {
    if (error instanceof TerafermaError && error.status === 401) invalidToken = true;
    message = describe(error);
  }
  const canStop = () => Boolean(rental?.id && !rental.stopping && instance?.status !== "stopped");
  const syncPi = (value: Generation) => run("/usr/bin/python3", [piConfig, "--context", String(value.context), "--max-tokens", String(value.maxOutput)], { timeout: 5000 });

  async function persistMeter(id: number) {
    const inference = proxy.inference();
    if (meter?.id === id && meter.inference === inference && meter.gpu === gpuMetrics) return;
    const snapshot = { id, inference, gpu: gpuMetrics };
    await bb.storage.kv.set(meterKey, snapshot);
    meter = snapshot;
  }

  function sampleGpu(id: number, port: number) {
    if (Date.now() - lastGpuAt < 8000) return;
    lastGpuAt = Date.now();
    const command = "nvidia-smi --query-gpu=power.draw,memory.used,memory.total,utilization.gpu,temperature.gpu --format=csv,noheader,nounits -i 0";
    void run("/usr/bin/ssh", [...sshArgs(port, id), "-S", socket, host, command], { timeout: 3000, signal: abort.signal })
      .then(({ stdout }) => {
        if (rental?.id === id && !rental.stopping) gpuMetrics = readGpu(stdout, gpuMetrics, Date.now()) ?? gpuMetrics;
      }, () => { /* GPU telemetry is optional. */ });
  }
  function readStatus(): z.infer<typeof statusSchema> {
    const activity = proxy.activity();
    const billingAt = rental?.billingAt ?? null;
    const displayedInstance = instance ?? previousInstance;
    return {
      configured: Boolean(token), invalidToken, ready: isReady, active: activity.active,
      engine: rental ? rental.engine ?? "strata" : null, canUseStrata, metrics,
      gpuModel: rental ? rental.gpuModel ?? defaultGpu : selectedGpu,
      generation: rental ? rental.generation ?? defaultGeneration : generation, inference: proxy.inference(), gpu: gpuMetrics,
      phase: rental?.stopping ? "stopping" : !rental ? "off" : isReady ? "ready" : rental.verified ? "reconnecting" : instance?.status !== "running" ? "starting" : instance.workspace_ready === false ? "restoring" : "loading",
      canStop: canStop(), saving: Boolean(rental?.stopping && rental.verified && !rental.rebuild), download, serverId: rental?.id ?? displayedInstance?.id ?? null,
      hourlyRub: displayedInstance?.price_rub_hour ?? null, costRub: displayedInstance?.cost_rub ?? null,
      trafficRub: displayedInstance?.traffic_rub ?? null,
      balanceRub: invalidToken ? null : balance?.rub ?? null, balanceCheckedAt: invalidToken ? null : balance?.checkedAt ?? null, balanceUnavailable,
      billing: instance?.billing ?? null, billingAt, deadline: billingAt === null ? null : billingAt + hour,
      idleAt: rental && !rental.stopping && !rental.idleDisabled && activity.active === 0 && activity.lastActivity !== null ? activity.lastActivity + idle : null,
      idleDisabled: rental?.idleDisabled === true,
      message: rental?.failure ?? message ?? setupMessage ?? (instance?.note === "Сервер готов" && !isReady ? null : instance?.note) ?? instance?.stage_note ?? null, lastStop,
      dashboard: rental?.id ? `https://teraferma.io/kabinet/#server/${rental.id}` : dashboard,
      tokenSettings,
    };
  }
  async function stopLocal() {
    connection?.abort();
    await connecting;
    if (tunnelPortNumber !== null) await closeTunnel(tunnelPortNumber);
    tunnelPortNumber = null;
    healthFailures = 0;
    isReady = false;
    proxy.allow(false);
  }
  function connect(port: number, serverId: number, rebuild: boolean, openTunnel: boolean) {
    if (connecting || Date.now() - lastConnect < 20_000) return;
    lastConnect = Date.now();
    const controller = new AbortController();
    const engine = rental?.engine ?? "strata";
    const config = engineFiles[engine];
    const model = rental?.generation ?? defaultGeneration;
    const drafting = model.dflash ? "dflash2" : "off";
    const launchArgs = `${engine === "seppia" ? "8098 " : ""}${model.context} ${drafting}`;
    connection = controller;
    const signal = AbortSignal.any([controller.signal, abort.signal]);
    connecting = (async () => {
      const args = sshArgs(port, serverId);
      if (openTunnel) {
        if (tunnelPortNumber !== null && tunnelPortNumber !== port) await closeTunnel(tunnelPortNumber);
        await closeTunnel(port);
        tunnelPortNumber = null;
        healthFailures = 0;
      }
      if (signal.aborted) return;
      try {
        let retryStrata = false;
        if (rebuild) {
          const remote = (command: string) => run("/usr/bin/ssh", [...args, host, command], { timeout: 12000, signal });
          const { stdout } = await remote(inspectSetup(config.remote, drafting));
          const [stage, received] = (stdout.trim().split("\n").at(-1) ?? "").split(" ");
          retryStrata = stage === "serve-failed" && engine === "strata" && rental?.verified === true;
          if (stage === "missing") {
            const scpArgs = args.map(arg => arg === "-p" ? "-P" : arg);
            const setupFiles = config.files.map(file => `${config.local}/${file}`);
            await run("/usr/bin/scp", [...scpArgs, ...setupFiles, `${host}:${config.remote}/`], { timeout: 120000, signal });
            await remote(beginSetup(config.remote, drafting));
          }
          if (stage !== "ready" && !retryStrata) {
            if (!signal.aborted) {
              const bytes = Math.min(Number(received) || 0, weightsBytes);
              download = stage === "preparing" ? bytes / weightsBytes : null;
              if (stage === "failed") setupFailure = "Qwen завершила подготовку с ошибкой. Аренда останавливается.";
              else if (stage === "serve-failed") setupFailure = "Движок Qwen завершился с ошибкой. Аренда останавливается.";
              else if (bytes >= weightsBytes) setupMessage = "Основные веса скачаны. Движок завершает подготовку.";
              else if (bytes > 0) setupMessage = `Основные веса: ${gigabytes.format(bytes / 1e9)} из ${gigabytes.format(weightsBytes / 1e9)} ГБ.`;
              else setupMessage = "Тераферма загружает модель из исходных файлов.";
            }
            return;
          }
          setupMessage = null;
          download = null;
        }
        await run("/usr/bin/ssh", [...args, host, `bash ${config.remote}/start-cloud.sh ${launchArgs}${retryStrata ? " retry" : ""}`], { timeout: 16000, signal });
        if (openTunnel) {
          await run("/usr/bin/ssh", [...args, "-M", "-S", socket, "-fNT", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${tunnelPort}:127.0.0.1:8098`, host], { timeout: 15000, signal });
          tunnelPortNumber = port;
        }
      } catch {
        if (!signal.aborted) message = rental?.verified ? "BB повторит проверку соединения с Qwen4." : "Не удалось запустить Qwen или подключить SSH. BB повторит подключение.";
      }
    })().finally(() => { connecting = null; connection = null; });
  }
  async function checkConnection(current: Rental, hostId: number, port: number) {
    if (tunnelPortNumber !== port) {
      if (proxy.activity().active) return;
      isReady = false;
      proxy.allow(false);
      connect(port, hostId, current.rebuild === true, true);
      return;
    }
    if (await ready((current.generation ?? defaultGeneration).context, abort.signal)) {
      healthFailures = 0;
      isReady = true;
      if (!hasBeenReady) {
        if (!current.verified) await store({ ...current, verified: true });
        hasBeenReady = true;
        proxy.reset();
        proxy.arm();
      }
      proxy.allow(true);
      sampleGpu(hostId, port);
      if (Date.now() - lastMetricsAt >= 8000) {
        lastMetricsAt = Date.now();
        const seppia = current.engine === "seppia";
        try {
          const response = await fetch(`http://127.0.0.1:${tunnelPort}${seppia ? "/v1/stats" : "/metrics"}`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]) });
          if (response.ok) {
            const body = await response.json();
            if (seppia) {
              const last = metricsSchema.safeParse(body.last_request);
              if (last.success && last.data.generated_tokens > 0) metrics = last.data;
            } else {
              const reading = strataMetricsSchema.safeParse(body).data?.requests[0];
              if (reading && reading.decode_ms > 0 && reading.engine_generated > 0) {
                metrics = { decode_tok_s: Math.max(0, reading.engine_generated - 1) * 1000 / reading.decode_ms,
                  ttft_s: reading.first_engine_token_s, generated_tokens: reading.engine_generated };
              }
            }
          }
        } catch { /* Stats never gate readiness. */ }
      }
      return;
    }

    healthFailures++;
    if (healthFailures < healthFailuresBeforeRecovery || abort.signal.aborted) return;
    if (proxy.activity().active) return;
    isReady = false;
    proxy.allow(false);
    proxy.setUnavailable("BB восстанавливает SSH-туннель к Qwen4.");
    if (!await tunnelIsRunning(port, abort.signal)) {
      if (abort.signal.aborted) return;
      tunnelPortNumber = null;
      lastConnect = 0;
      connect(port, hostId, current.rebuild === true, true);
      return;
    }
    if (!proxy.activity().active && !abort.signal.aborted) {
      connect(port, hostId, current.rebuild === true, false);
    }
  }
  async function sendStop(current: Rental) {
    if (!current.id || Date.now() - (current.stopAttemptedAt ?? 0) < stopRetryDelay) return;
    await store({ ...current, stopAttemptedAt: Date.now() });
    await api().stop(current.id, current.verified === true && !current.rebuild);
  }

  async function requestStop(reason: "manual" | "idle" | "setup" | "network") {
    const current = rental;
    if (!current?.id || !canStop()) return;
    const activity = proxy.activity();
    if (reason === "idle" && (current.idleDisabled || activity.active || activity.lastActivity === null || Date.now() - activity.lastActivity < idle)) return;
    const intent = { ...current, stopping: reason === "setup" ? "manual" as const : reason,
      ...(reason === "setup" && { failure: setupFailure ?? "Срок подготовки истёк. Аренда останавливается." }) };
    await store(intent);
    proxy.allow(false);
    isReady = false;
    message = null;
    await sendStop(intent);
  }
  async function reconcile() {
    if ((!rental && !legacyId) || !token || invalidToken || abort.signal.aborted) return;
    const client = api();
    if (legacyId !== null) {
      const legacy = await client.get(legacyId);
      if (legacy.status === "stopped") previousInstance = legacy;
      else if (matching(legacy) && legacy.gpu === defaultGpu) {
        const stopping = legacy.note?.startsWith("Сохраняем папку") ? "manual" : undefined;
        await store({ id: legacyId, requestedAt: Date.now(), ...(stopping && { stopping, verified: true, stopAttemptedAt: Date.now() }) });
      }
      await bb.storage.kv.delete("hour-slot");
      legacyId = null;
    }
    if (!rental) return;
    if (!rental.id) {
      const active = (await client.list()).filter(srv => matching(srv) && srv.gpu === (rental?.gpuModel ?? defaultGpu));
      const requestTime = rental.requestedAt;
      const found = active.filter(srv => srv.created_at == null || Date.parse(srv.created_at) >= requestTime - 10_000);
      if (found.length === 1) await store({ ...rental, id: found[0].id });
      else if (active.length === 0 && Date.now() - requestTime > pendingWait) {
        await store(null);
        message = "Тераферма не создала сервер. Можно повторить запуск.";
      }
      return;
    }
    instance = await client.get(rental.id);
    if (meterId !== rental.id) {
      meterId = rental.id;
      proxy.setInference(emptyInference);
      gpuMetrics = null;
      lastGpuAt = 0;
    }
    message = null;
    if (instance.status === "stopped" && instance.billing !== true) {
      const stopped = instance;
      const retryOffer = rental.stopping === "network" && !rental.retriedNetwork && rental.billingAt === undefined
        && stopped.cost_rub === 0 && stopped.traffic_rub === 0 ? rental.offerId : undefined;
      const minMbps = rental.minMbps;
      const engine = rental.engine;
      const retryGpu = rental.gpuModel ?? defaultGpu;
      const previousGeneration = rental.generation ?? defaultGeneration;
      previousInstance = stopped;
      lastStop = rental.stopping === "network" ? null : rental.stopping ?? null;
      const networkFailure = `Тераферма подставила машину с каналом ниже ${minMbps} Мбит/с. Сервер остановлен.`;
      message = rental.stopping === "network" ? networkFailure : rental.failure ?? stopped.error ?? null;
      await store(null);
      updatePower(false);
      await stopLocal();
      await persistMeter(stopped.id).catch(() => undefined);
      setupMessage = null;
      download = null;
      setupFailure = null;
      proxy.reset();
      instance = null;
      const pendingBalance = accountRequest;
      if (pendingBalance) void pendingBalance.catch(() => undefined).then(() => refreshBalance(true));
      else void refreshBalance(true);
      if (retryOffer !== undefined) {
        try {
          await start({ rebuild: true, minMbps, engine }, retryOffer, previousGeneration, retryGpu);
          message = `Тераферма выдала медленную машину. Проверяем следующее предложение ${gpuProfiles[retryGpu].label}.`;
        } catch (error) {
          handleError(error);
          message = `${networkFailure} ${message}`;
          previousInstance = stopped;
        }
      }
      return;
    }
    await persistMeter(instance.id).catch(() => undefined);
    if (instance.billing && !rental.billingAt) {
      const since = Date.parse(instance.billing_since ?? "");
      const billingAt = Number.isFinite(since) ? Math.min(Date.now(), Math.max(rental.requestedAt, since)) : Date.now();
      await store({ ...rental, billingAt });
    }
    updatePower(Boolean(rental?.billingAt));
    if (!rental) return;
    if (rental.stopping) {
      if (!["stopping", "saving", "stopped"].includes(instance.status)) await sendStop(rental);
      return;
    }
    if (!rental.verified && instance.gpu && instance.gpu !== (rental.gpuModel ?? defaultGpu)) {
      setupFailure = `Тераферма выдала другую модель GPU вместо ${gpuProfiles[rental.gpuModel ?? defaultGpu].label}. Аренда останавливается.`;
      await requestStop("setup");
      return;
    }
    const mbps = instance.specs?.net_down_mbps;
    if (rental.minMbps && !rental.stopping && !rental.verified && mbps != null && mbps < rental.minMbps) {
      await requestStop("network");
      return;
    }
    if (setupFailure) {
      await requestStop("setup");
      return;
    }
    if (rental.rebuild && !rental.verified && rental.billingAt && Date.now() - rental.billingAt >= setupLimit) {
      await requestStop("setup");
      return;
    }
    if (instance.status !== "running" || instance.workspace_ready === false) {
      isReady = false;
      proxy.allow(false);
      return;
    }
    if (instance.workspace_ready === true && rental.billingAt && !rental.rebuild) proxy.arm();
    const access = instance.access?.ssh;
    if (access?.host === "teraferma.io" && access.user === "root") {
      await checkConnection(rental, instance.id, access.port);
    }
    const started = rental.billingAt;
    if (started && !lateReminder && Date.now() >= started + hour - 300_000 && Date.now() < started + hour) {
      lateReminder = true;
      speak("Через пять минут пройдёт час аренды Терафермы.");
    }
    if (started && !expiryReminder && Date.now() >= started + hour) {
      expiryReminder = true;
      speak("Прошёл час аренды Терафермы.");
    }
    const activity = proxy.activity();
    if (!rental?.idleDisabled && canStop() && !activity.active && activity.lastActivity !== null && Date.now() - activity.lastActivity >= idle && Date.now() - lastAutoStop >= 20_000) {
      lastAutoStop = Date.now();
      await requestStop("idle");
    }
  }
  const poll = () => {
    if (polling || abort.signal.aborted) return;
    polling = true;
    void exclusive(reconcile).catch(handleError).finally(() => { polling = false; });
  };
  settings.onChange(value => { setToken(value.apiToken); void refreshBalance(); poll(); });

  async function prepareStart(options: z.infer<typeof rebuildSchema> | null, model: Generation, gpu = selectedGpu, excludedOffer?: number) {
    if (rental || legacyId) throw new Error("BB уже управляет арендой Терафермы.");
    if (!listening) throw new Error("BB ещё запускает локальный API. Повторите через несколько секунд.");
    const engine = options?.engine ?? "strata";
    if (!supportsContext(engine, model.context)) throw new Error("Для окна 1M выберите Strata. В профиле Seppia доступны окна до 200K.");
    if (!supportsGpu(engine, gpu)) throw new Error("Сборка Seppia рассчитана на RTX 4090. Для выбранной карты используйте Strata.");
    const hardware = gpuProfiles[gpu];
    const config = engineFiles[engine];
    try { await Promise.all([access(key), access(piConfig), ...config.files.map(file => access(`${config.local}/${file}`))]); }
    catch { throw new Error("Не готовы SSH-ключ или файлы запуска. Выполните ./install.sh из rentgpu-fast перед арендой."); }
    const client = api();
    const minMbps = options?.minMbps ?? defaultMinMbps;
    const downloadGb = (weightsBytes + (model.dflash ? draftBytes : 0)) / 1e9;
    const [existing, catalog, account] = await Promise.all([client.list(), client.compatibleOffers(gpu, diskGb, minMbps, downloadGb), readAccount()]);
    if (existing.some(matching)) throw new Error("В кабинете уже есть аренда поддерживаемой GPU с PyTorch. Проверьте её перед новым запуском.");
    if (!account.verified || !account.ssh_key_set) throw new Error("Проверьте подтверждение почты и SSH-ключ в настройках Терафермы.");
    const offers = catalog.filter(offer => offer.id !== excludedOffer);
    if (!offers.length) throw new Error(`Свободной ${hardware.label} от ${minMbps} Мбит/с до ${hardware.hourlyCap} ₽/ч с указанными тарифами сейчас нет.`);
    const costForFirstHour = (offer: (typeof offers)[number]) => offer.hourlyRub + offer.downloadRub;
    const affordable = offers.filter(offer => costForFirstHour(offer) <= account.balance_rub);
    affordable.sort((a, b) => Number(b.networkMbps >= defaultMinMbps) - Number(a.networkMbps >= defaultMinMbps));
    if (options?.preferOffer) affordable.sort((a, b) => Number(b.id === options.preferOffer) - Number(a.id === options.preferOffer));
    const best = affordable[0] ?? offers.reduce((lowest, offer) => costForFirstHour(offer) < costForFirstHour(lowest) ? offer : lowest);
    const firstHourRub = costForFirstHour(best);
    const problem = affordable.length ? null : `Для часа аренды и загрузки весов нужно около ${Math.ceil(firstHourRub)} ₽ на балансе.`;
    return { client, engine, minMbps, affordable, preview: {
      offer: { id: best.id, hourlyRub: best.hourlyRub, diskHourlyRub: best.diskHourlyRub, networkMbps: best.networkMbps,
        trafficRate: best.trafficRate, downloadGb, downloadRub: best.downloadRub, firstHourRub, checkedAt: Date.now() },
      problem,
    } };
  }

  async function start(options: z.infer<typeof rebuildSchema> | null, excludedOffer?: number, model = generation, gpu = selectedGpu) {
    if (rental || legacyId) return readStatus();
    const { client, engine, minMbps, affordable, preview } = await prepareStart(options, model, gpu, excludedOffer);
    if (preview.problem) throw new Error(preview.problem);
    await syncPi(model);
    proxy.setGeneration(model);
    previousInstance = null;
    lastStop = null;
    message = null;
    setupMessage = null;
    download = null;
    setupFailure = null;
    metrics = null;
    lastMetricsAt = 0;
    lateReminder = false;
    expiryReminder = false;
    hasBeenReady = false;
    lastConnect = 0;
    lastAutoStop = 0;
    for (const offer of affordable.slice(0, 5)) {
      const pending: Rental = {
        requestedAt: Date.now(), minMbps, rebuild: true, offerId: offer.id, engine, generation: model, gpuModel: gpu,
        ...(excludedOffer !== undefined && { retriedNetwork: true }),
      };
      await store(pending);
      try {
        const id = await client.start(offer.id, diskGb, false);
        await store({ ...pending, id });
        return;
      } catch (error) {
        if (error instanceof TerafermaError && error.offerUnavailable) {
          message = `Машину уже заняли. Пробуем следующее предложение ${gpuProfiles[gpu].label}.`;
          continue;
        }
        if (error instanceof TerafermaError && error.status < 500 && ![408, 409, 429].includes(error.status)) await store(null);
        throw error;
      }
    }
    await store(null);
    throw new Error(`Доступные ${gpuProfiles[gpu].label} уже заняли. Тераферма не создала аренду, можно повторить поиск.`);
  }
  const safely = async (operation: () => Promise<unknown>) => exclusive(async () => {
    try { await operation(); } catch (error) { handleError(error); }
    return readStatus();
  });
  async function saveGeneration(value: Generation) {
    if (rental || legacyId) throw new Error("Изменить параметры можно между арендами.");
    await syncPi(value);
    await bb.storage.kv.set(optionsKey, value);
    generation = value;
    proxy.setGeneration(value);
    message = null;
  }
  bb.rpc.register(rpcContract, {
    status: readStatus,
    refresh_balance: async () => { await refreshBalance(true); return readStatus(); },
    configure: value => safely(async () => {
      const account = await teraferma(value, abort.signal).account();
      if (!account.verified || !account.ssh_key_set) throw new Error("Подтвердите почту и добавьте SSH-ключ в настройках Терафермы.");
      await settings.experimental_set({ apiToken: value });
      setToken(value);
      balance = { rub: account.balance_rub, checkedAt: Date.now() };
      balanceUnavailable = false;
      lastBalanceAttempt = Date.now();
      unchangedBalancePolls = 0;
      message = null;
      poll();
    }),
    set_gpu: gpu => safely(async () => {
      if (rental || legacyId) throw new Error("Выбрать карту можно между арендами.");
      await bb.storage.kv.set(gpuModelKey, gpu);
      selectedGpu = gpu;
      message = null;
    }),
    set_context: context => safely(() => saveGeneration(withContext(generation, context))),
    generation: value => safely(() => saveGeneration(value)),
    preflight: options => exclusive(async () => {
      try { return (await prepareStart(options, { ...generation, dflash: options?.dflash ?? generation.dflash })).preview; }
      catch (error) {
        if (error instanceof TerafermaError && error.status === 401) invalidToken = true;
        return { offer: null, problem: describe(error) };
      }
    }),
    start: options => safely(() => start(options)),
    attach: ({ id, minMbps, engine = "strata" }) => safely(async () => {
      if (rental) throw new Error("BB уже управляет арендой Терафермы.");
      if (!supportsContext(engine, generation.context)) throw new Error("Для окна 1M выберите Strata. В профиле Seppia доступны окна до 200K.");
      const current = await api().get(id);
      const created = Date.parse(current.created_at ?? "");
      const gpu = gpuModelSchema.safeParse(current.gpu);
      if (!gpu.success || !matching(current) || !Number.isFinite(created) || Date.now() - created > 900_000) throw new Error("Подключить можно недавно созданную аренду поддерживаемой GPU с PyTorch.");
      if (!supportsGpu(engine, gpu.data)) throw new Error("Сборка Seppia рассчитана на RTX 4090. Для выбранной карты используйте Strata.");
      const config = engineFiles[engine];
      await Promise.all([access(key), ...config.files.map(file => access(`${config.local}/${file}`))]);
      await syncPi(generation);
      proxy.setGeneration(generation);
      await store({ id, requestedAt: created, rebuild: true, minMbps, engine, generation, gpuModel: gpu.data });
      instance = current;
      message = null;
      poll();
    }),
    auto_stop: enabled => safely(async () => {
      if (!rental?.id || rental.stopping) return;
      await store({ ...rental, idleDisabled: !enabled });
      if (enabled) {
        proxy.reset();
        if (isReady) proxy.arm();
        lastAutoStop = 0;
      }
    }),
    stop: () => safely(() => requestStop("manual")),
  });
  bb.cli.register({
    name: "tera-qwen-slot", summary: "Управление арендой Qwen в Тераферме",
    commands: [{ name: "status", summary: "Статус аренды", usage: "bb tera-qwen-slot status" }],
    async run([action]) {
      return { exitCode: 0, stdout: action === "status" ? JSON.stringify(readStatus()) : "bb tera-qwen-slot status" };
    },
  });
  bb.background.service("qwen-session", {
    async start(signal) {
      if (old.success) await closeTunnel(old.data.port, oldSocket);
      await proxy.listen();
      if (rental?.verified) proxy.setUnavailable("BB восстанавливает SSH-туннель к Qwen4.");
      else if (rental) proxy.setUnavailable("Qwen4 готовится. Статус запуска виден в панели Терафермы в BB.");
      listening = true;
      void refreshBalance();
      try {
        while (!signal.aborted) {
          poll();
          if (rental || legacyId) void refreshBalance();
          await sleep(3500, undefined, { signal }).catch(() => undefined);
        }
      } finally {
        listening = false;
        proxy.close();
      }
    },
  });
  bb.onDispose(async () => { abort.abort(); updatePower(false); await stopLocal(); });
}
