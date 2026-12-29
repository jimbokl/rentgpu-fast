import { glmContract, glmRental } from "./glm-rental.ts";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { modelPort, modelProxy, tunnelPort } from "./model-proxy.ts";
import { agentLimitSchema, contextWindows, defaultAgentLimit, defaultGeneration, engineSchema, generationSchema, profileGeneration, rosettaModelId, rosettaProfile, seppiaContextSchema, seppiaDflashProfile, supportsContext, withContext, type EngineProfile, type Generation } from "./generation.ts";
import { benchmarkPlanSchema, isolatedBenchmark, isolatedBenchmarkStatusSchema } from "./benchmark-rental.ts";
import { emptyInference, gpuSchema, inferenceSchema, readGpu, readHostMemory, requestActivitySchema, type Gpu } from "./inference.ts";
import { defaultGpu, diskGb, draftBytes, gpuModelSchema, gpuProfiles, supportsGpu, teraferma, template, weightsBytes } from "./teraferma.ts";
import { defaultProvider, defaultRentalPlan, defaultUsdRub, hostSpecsSchema, providerProfiles, providerSchema, rentalPlanSchema, RentalProviderError, selectHosts, sessionCost, spendingLimit, type Instance, type RentalProvider, type RentalProviderId, type SshEndpoint } from "./rental-provider.ts";
import { vast } from "./vast.ts";
import { rentalCli } from "./rental-cli.ts";
import { dealScanner, dealsSchema, estimateSprint } from "./gpu-deals.ts";
import { createGpuWatch, watchSchema } from "./gpu-watch.ts";
import { openPriceHistory, priceReportSchema } from "./gpu-price-history.ts";

const run = promisify(execFile);
const legacyEndpoint = { host: "teraferma.io", user: "root" } as const;
const key = `${homedir()}/.ssh/teraferma_qwen4_ed25519`;
const assets = `${homedir()}/.local/share`;
const piConfig = `${assets}/rentgpu-fast/install-model.py`;
const freehandDir = `${assets}/rentgpu-fast/freehand`;
const opencodeDir = `${assets}/rentgpu-fast/opencode`;
const modelId = "qwen4-35b-a3b-abliterated-q3-strata-1m";
const seppiaFiles = ["setup-cloud.sh", "prepare-cloud.sh", "start-cloud.sh", "range-download.py", "shard-sizes.txt", "shared-weights.sh"];
const rosettaWeights = 19_906_436_256;
const weightSize = (engine: EngineProfile) => engine === rosettaProfile ? rosettaWeights : weightsBytes;
const downloadSize = (engine: EngineProfile, model: Generation) => (weightSize(engine) +
  (engine === rosettaProfile ? 231_041_958 + 594_373_580 : model.dflash ? draftBytes : 0)) / 1e9;
const engineFiles = {
  rosetta: { local: `${assets}/rentgpu-fast/rosetta`, remote: "/workspace/rosetta-q5-b13171", files: ["prepare-cloud.sh", "setup-cloud.sh", "start-cloud.sh", "range-download.py", "runtime-compat.sh", "runtime.sh"] },
  strata: { local: `${assets}/rentgpu-fast/strata`, remote: "/workspace/qwen4-strata", files: ["setup-cloud.sh", "prepare-cloud.sh", "start-cloud.sh", "profile.json", "shared-weights.sh"] },
  seppia: { local: `${assets}/rentgpu-fast/cloud`, remote: "/workspace/qwen4-seppia", files: [...seppiaFiles, "runtime.sha256"] },
  [seppiaDflashProfile]: { local: `${assets}/rentgpu-fast/cloud`, remote: "/workspace/qwen4-seppia-dflash2", files: [...seppiaFiles, "runtime-context.sha256", "runtime-sm86.sha256", "runtime-compat.sh", "SEPPIA-LICENSE", "SEPPIA-THIRD-PARTY-NOTICES.txt"] },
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
const receiptsKey = "rental-receipts";
const maxReceipts = 50;
const optionsKey = "generation-options";
const seppiaContextKey = "seppia-context";
const agentLimitKey = "agent-limit";
const engineKey = "engine-profile";
const gpuModelKey = "gpu-model";
const providerKey = "rental-provider";
const planKey = "rental-plan";
type Drafting = "dflash2" | "off";
function inspectSetup(remoteDir: string, drafting: Drafting, engine: EngineProfile) {
  // Seppia writes ranges into a sparse file. Strata appends to a sequential file.
  const sparse = engine !== "strata";
  return `mkdir -p ${remoteDir}/logs
cd ${remoteDir}
if test -f serve.failed; then printf serve-failed
elif test -f setup.failed; then printf failed
elif test -f .ready${engine === rosettaProfile ? " && grep -qx rosetta-b13171 .ready" : engine === seppiaDflashProfile ? " && grep -qx astra-s4 .ready" : drafting === "dflash2" ? " && ! grep -qx off .ready" : ""}; then printf ready
elif test -s setup.pid && kill -0 "$(cat setup.pid)" 2>/dev/null; then
    printf 'preparing '
    find -L ${engine === rosettaProfile ? "model" : "model/UD-Q3_K_XL"} -maxdepth 1 -type f -name '*.gguf*' -printf '${sparse ? "%b" : "%s"}\\n' 2>/dev/null | awk '{sum += $1 * ${sparse ? 512 : 1}} END {printf "%.0f", sum}'
else printf missing; fi`;
}
const beginSetup = (remoteDir: string, drafting: Drafting, engine: EngineProfile) => `cd ${remoteDir}
nohup bash prepare-cloud.sh ${drafting}${engine === seppiaDflashProfile ? " context" : ""} >> logs/setup.log 2>&1 </dev/null &
echo $! > setup.pid`;
const tokenSchema = z.string().trim().regex(/^tf_live_[A-Za-z0-9_-]{12,160}$/);
const vastKeySchema = z.string().trim().regex(/^[A-Za-z0-9._~-]{16,256}$/);
const benchmarkLeaseSchema = benchmarkPlanSchema.extend({ stopAt: z.number(), downloadUsd: z.number().nonnegative() });
const rentalSchema = z.object({
  id: z.number().int().positive().optional(), requestedAt: z.number(), billingAt: z.number().optional(), readyAt: z.number().optional(),
  rebuild: z.literal(true).optional(), minMbps: z.number().optional(), verified: z.boolean().optional(),
  idleDisabled: z.boolean().optional(), stopping: z.enum(["manual", "idle", "network", "limit"]).optional(),
  offerId: z.number().int().positive().optional(), retriedNetwork: z.literal(true).optional(), engine: engineSchema.optional(), failure: z.string().optional(),
  sessionCeiling: z.number().positive().optional(),
  limitAt: z.number().optional(),
  spend: z.object({ amount: z.number().positive(), hourly: z.number().positive(), download: z.number().nonnegative() }).optional(),
  generation: generationSchema.optional(), gpuModel: gpuModelSchema.optional(), stopAttemptedAt: z.number().optional(),
  provider: providerSchema.optional(), label: z.string().optional(), cancelPending: z.boolean().optional(),
  benchmark: benchmarkLeaseSchema.optional(),
});
type Rental = z.infer<typeof rentalSchema>;
const rebuildSchema = z.object({ rebuild: z.literal(true), engine: engineSchema.optional(), preferOffer: z.number().int().positive().optional(), minMbps: z.number().int().positive().optional() });
type StartOptions = z.infer<typeof rebuildSchema> & { benchmark?: z.infer<typeof benchmarkPlanSchema>; sessionCeiling?: number; limitAt?: number };
const preflightOptions = rebuildSchema.extend({ dflash: z.boolean().optional() });
const comparisonOptions = preflightOptions.pick({ dflash: true, minMbps: true });
const dealOptions = comparisonOptions.pick({ dflash: true }).extend({ plan: rentalPlanSchema.optional() });
const comparisonSchema = z.object({
  gpuModel: gpuModelSchema, plan: rentalPlanSchema, usdRub: z.number().positive(), minMbps: z.number().int().positive(),
  checkedAt: z.number(),
  quotes: z.array(z.object({
    provider: providerSchema,
    costs: z.object({ hourlyRub: z.number(), downloadRub: z.number(), sessionRub: z.number(), monthRub: z.number() }).nullable(),
    problem: z.string().nullable(),
  })),
});
const preflightSchema = z.object({
  provider: providerSchema,
  plan: rentalPlanSchema,
  estimate: z.object({ session: z.number(), month: z.number(), coversSession: z.boolean().nullable() }).nullable(),
  offer: z.object({
    id: z.number(), hourly: z.number(), diskHourly: z.number(), networkMbps: z.number(),
    specs: hostSpecsSchema, reliability: z.number(), premium: z.number().nonnegative(),
    trafficRate: z.number(), downloadGb: z.number(), download: z.number(), firstHour: z.number(),
    hourlyRub: z.number().optional(), diskHourlyRub: z.number().optional(), downloadRub: z.number().optional(), firstHourRub: z.number().optional(),
    checkedAt: z.number(),
  }).nullable(),
  problem: z.string().nullable(),
});
const engineCounter = z.number().int().nonnegative();
const metricsSchema = z.object({
  decode_tok_s: z.number().nonnegative(), ttft_s: z.number().nonnegative().optional(), generated_tokens: engineCounter,
  prefill_s: z.number().nonnegative().optional(), prompt_tokens: engineCounter.optional(), reused_tokens: engineCounter.optional(),
});
const strataRequestSchema = z.object({
  decode_ms: z.number().nonnegative(), first_engine_token_s: z.number().nonnegative(), engine_generated: engineCounter,
  prompt_ms: z.number().nonnegative().nullish(), prompt_total: engineCounter.nullish(), prompt_read: engineCounter.nullish(),
  reused: engineCounter.nullish(), finish: z.string().nullish(),
});
const strataMetricsSchema = z.object({ requests: z.array(z.unknown()) });
const meterSchema = z.object({ id: z.number().int().positive(), provider: providerSchema.optional(), inference: inferenceSchema, gpu: gpuSchema.nullable() });
const receiptSchema = z.object({
  id: z.number().int().positive(), provider: providerSchema, requestedGpu: gpuModelSchema, reportedGpu: z.string().nullable(),
  engine: engineSchema.nullable(), context: z.literal(contextWindows).nullable(),
  requestedAt: z.number(), billingAt: z.number().nullable(), readyAt: z.number().nullable(), stoppedAt: z.number(),
  reason: z.enum(["manual", "idle", "setup", "network", "limit", "external"]),
  rentalAmount: z.number().nullable(), trafficAmount: z.number().nullable(), inference: inferenceSchema,
  totalAmount: z.number().optional(), chargesCheckedAt: z.number().nonnegative().optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
const statusSchema = z.object({
  gpuWatch: watchSchema,
  configured: z.boolean(), invalidToken: z.boolean(), ready: z.boolean(), active: z.number(),
  engine: engineSchema.nullable(), selectedEngine: engineSchema, canUseStrata: z.boolean(), metrics: metricsSchema.nullable(), gpuModel: gpuModelSchema,
  provider: providerSchema, currency: z.enum(["RUB", "USD"]), plan: rentalPlanSchema,
  generation: generationSchema, nextContext: z.literal(contextWindows), agentLimit: agentLimitSchema, inference: inferenceSchema,
  requestActivity: requestActivitySchema, gpu: gpuSchema.nullable(),
  phase: z.enum(["off", "starting", "restoring", "loading", "ready", "reconnecting", "stopping", "benchmark"]), canStop: z.boolean(), saving: z.boolean(),
  download: z.number().min(0).max(1).nullable(),
  downloadMbps: z.number().positive().nullable(), downloadEtaSeconds: z.number().int().nonnegative().nullable(),
  serverId: z.number().nullable(), hourlyRub: z.number().nullable(), costRub: z.number().nullable(), trafficRub: z.number().nullable(),
  balanceRub: z.number().nullable(), balanceCheckedAt: z.number().nullable(), balanceUnavailable: z.boolean(),
  hourlyAmount: z.number().nullable(), costAmount: z.number().nullable(), trafficAmount: z.number().nullable(), balanceAmount: z.number().nullable(),
  billingAt: z.number().nullable(), billing: z.boolean().nullable(), deadline: z.number().nullable(), idleAt: z.number().nullable(), idleDisabled: z.boolean(),
  limitAt: z.number().nullable(),
  message: z.string().nullable(), lastStop: z.enum(["manual", "idle"]).nullable(),
  lastReceipt: receiptSchema.nullable(),
  dashboard: z.string(), tokenSettings: z.string(),
});
export const rpcContract = defineRpcContract({
  ...glmContract,
  status: { input: z.null(), output: statusSchema },
  refresh_balance: { input: z.null(), output: statusSchema },
  refresh_receipt: { input: z.null(), output: statusSchema },
  configure: { input: tokenSchema, output: statusSchema },
  configure_vast: { input: vastKeySchema, output: statusSchema },
  set_provider: { input: providerSchema, output: statusSchema },
  set_gpu: { input: gpuModelSchema, output: statusSchema },
  set_engine: { input: engineSchema, output: statusSchema },
  set_plan: { input: rentalPlanSchema, output: statusSchema },
  set_context: { input: z.literal(contextWindows), output: statusSchema },
  set_agent_limit: { input: agentLimitSchema, output: statusSchema },
  generation: { input: generationSchema, output: statusSchema },
  preflight: { input: z.null().or(preflightOptions), output: preflightSchema },
  compare_providers: { input: z.null().or(comparisonOptions), output: comparisonSchema },
  gpu_deals: { input: z.null().or(dealOptions), output: dealsSchema },
  set_gpu_watch: { input: z.boolean(), output: statusSchema },
  gpu_price_history: { input: z.null(), output: priceReportSchema },
  start: { input: z.null().or(rebuildSchema), output: statusSchema },
  start_benchmark: { input: benchmarkPlanSchema, output: statusSchema },
  benchmark_access: { input: z.null(), output: z.object({ id: z.number().int().positive().nullable(),
    label: z.string(), stopAt: z.number(), ssh: z.object({ host: z.string(), user: z.literal("root"), port: z.number().int().positive() }).nullable(),
  }).nullable() },
  start_isolated_benchmark: { input: benchmarkPlanSchema, output: isolatedBenchmarkStatusSchema },
  isolated_benchmark_status: { input: z.null(), output: isolatedBenchmarkStatusSchema },
  stop_isolated_benchmark: { input: z.null(), output: isolatedBenchmarkStatusSchema },
  refresh_isolated_benchmark_receipt: { input: z.null(), output: isolatedBenchmarkStatusSchema },
  attach: { input: z.object({ id: z.number().int().positive(), minMbps: z.number().int().positive(), engine: engineSchema.optional() }), output: statusSchema },
  auto_stop: { input: z.boolean(), output: statusSchema },
  stop: { input: z.null(), output: statusSchema },
});

function sshArgs(port: number, serverId?: number, provider: RentalProviderId = defaultProvider) {
  return ["-i", key, "-p", String(port), "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=6", "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3", ...(serverId === undefined ? [] : ["-o", `HostKeyAlias=${provider}-qwen-${serverId}`])];
}
const sshHost = (endpoint: SshEndpoint) => `${endpoint.user}@${endpoint.host}`;
const closeTunnel = (endpoint: SshEndpoint, path = socket) => run("/usr/bin/ssh", [...sshArgs(endpoint.port), "-S", path, "-O", "exit", sshHost(endpoint)], { timeout: 3500 }).catch(() => undefined);
const tunnelIsRunning = (endpoint: SshEndpoint, signal: AbortSignal) =>
  run("/usr/bin/ssh", [...sshArgs(endpoint.port), "-S", socket, "-O", "check", sshHost(endpoint)], { timeout: 3500, signal }).then(() => true, () => false);

async function ready(context: number, signal: AbortSignal, requireDflash: boolean, engine?: EngineProfile) {
  try {
    const fetchStatus = (path: string) => fetch(`http://127.0.0.1:${tunnelPort}${path}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(healthTimeout)]),
    });
    const response = await fetchStatus("/health");
    const health = await response.json();
    if (engine === rosettaProfile) {
      if (!response.ok || health.status !== "ok") return false;
      const [models, props] = await Promise.all([fetchStatus("/v1/models"), fetchStatus("/props")]);
      return models.ok && props.ok && (await models.json()).data?.some((model: { id: string }) => model.id === rosettaModelId) === true &&
        (await props.json()).default_generation_settings?.n_ctx === context;
    }
    if (!response.ok || health.loaded !== true || health.max_context !== context || health.model !== modelId) return false;
    if (!requireDflash) return true;
    const stats = await fetchStatus("/v1/stats");
    return stats.ok && (await stats.json()).drafter?.kind === "dflash2";
  } catch { return false; }
}

const matching = (srv: Instance) => srv.status !== "stopped" && gpuModelSchema.safeParse(srv.gpu).success && srv.gpu_count === 1 && srv.template === template;
const describe = (error: unknown) => error instanceof Error ? error.message : "Провайдер аренды недоступен.";
const authError = (error: unknown) => error instanceof RentalProviderError && [401, 403].includes(error.status);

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
  const settings = bb.settings.define({
    apiToken: { type: "string", label: "API-токен Терафермы", secret: true },
    vastApiKey: { type: "string", label: "API-ключ Vast.ai", secret: true },
  });
  let credentials = await settings.get();
  const managed = rentalSchema.safeParse(await bb.storage.kv.get("managed-rental"));
  let rental: Rental | null = managed.success ? managed.data : null;
  let generation = generationSchema.safeParse(await bb.storage.kv.get(optionsKey)).data ?? defaultGeneration;
  let seppiaContext = seppiaContextSchema.safeParse(await bb.storage.kv.get(seppiaContextKey)).data ?? 409600;
  let selectedEngine = engineSchema.safeParse(await bb.storage.kv.get(engineKey)).data ?? "strata";
  const generationFor = (engine: EngineProfile, options: Generation) => profileGeneration(engine, options, seppiaContext);
  const selectedGeneration = () => generationFor(selectedEngine, generation);
  const engineFor = (options: StartOptions | null) => options?.engine ?? (options?.benchmark ? "strata" : selectedEngine);
  let selectedGpu = gpuModelSchema.safeParse(await bb.storage.kv.get(gpuModelKey)).data ?? defaultGpu;
  let selectedProvider = providerSchema.safeParse(await bb.storage.kv.get(providerKey)).data ?? defaultProvider;
  let plan = rentalPlanSchema.safeParse(await bb.storage.kv.get(planKey)).data ?? defaultRentalPlan;
  const canUseStrata = await access(`${engineFiles.strata.local}/profile.json`).then(() => true, () => false);
  const old = z.object({ port: z.number().int().min(1).max(65535), url: z.string() }).safeParse(await bb.storage.kv.get("hour-slot"));
  const oldId = old.success ? /^https:\/\/teraferma\.io\/kabinet\/#server\/(\d{1,12})$/.exec(old.data.url)?.[1] : undefined;
  let legacyId = !managed.success && oldId ? Number(oldId) : null;
  const providerId = () => rental ? rental.provider ?? defaultProvider : legacyId ? defaultProvider : selectedProvider;
  const profile = () => providerProfiles[providerId()];
  const tokenFor = (provider: RentalProviderId) => provider === "vast" ? credentials.vastApiKey : credentials.apiToken;
  const token = () => tokenFor(providerId());
  const proxy = modelProxy();
  let agentLimit = agentLimitSchema.safeParse(await bb.storage.kv.get(agentLimitKey)).data ?? defaultAgentLimit;
  proxy.setAgentLimit(agentLimit);
  proxy.setGeneration(rental?.generation ?? (rental ? defaultGeneration : selectedGeneration()));
  const savedMeter = meterSchema.safeParse(await bb.storage.kv.get(meterKey)).data;
  let receipts = z.array(receiptSchema).safeParse(await bb.storage.kv.get(receiptsKey)).data ?? [];
  let meter = (savedMeter?.provider ?? defaultProvider) === providerId() && (!rental || savedMeter?.id === rental.id) ? savedMeter : undefined;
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
  let balance: { amount: number; checkedAt: number } | null = null;
  let balanceUnavailable = false;
  let lastBalanceAttempt: number | null = null;
  let unchangedBalancePolls = 0;
  let accountRequest: ReturnType<RentalProvider["account"]> | null = null;
  let lastStop: "manual" | "idle" | null = null;
  let tunnelEndpoint: SshEndpoint | null = null;
  let healthFailures = 0;
  let connecting: Promise<void> | null = null;
  let setupMessage: string | null = null;
  let download: { bytes: number; progressAt: number; bytesPerSecond: number | null } | null = null;
  const downloadStallAfter = 60_000;
  function trackDownload(bytes: number, now = Date.now()) {
    if (!download || bytes < download.bytes || now - download.progressAt >= downloadStallAfter) {
      download = { bytes, progressAt: now, bytesPerSecond: null };
    } else if (bytes > download.bytes && now > download.progressAt) {
      const rate = (bytes - download.bytes) * 1000 / (now - download.progressAt);
      const bytesPerSecond = download.bytesPerSecond == null ? rate : download.bytesPerSecond * 0.6 + rate * 0.4;
      download = { bytes, progressAt: now, bytesPerSecond };
    }
  }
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
    proxy.setUnavailable(value?.stopping || value?.cancelPending ? "Сервер останавливается." : value?.verified ? "BB восстанавливает SSH-туннель к модели." : value ? "Модель готовится. Статус запуска виден в панели RentGPU Fast." : "Модель выключена. Запустите сервер в панели RentGPU Fast.");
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
  const clientFor = (provider: RentalProviderId, value?: string): RentalProvider => {
    if (provider === "vast") return vast(value, abort.signal, `${key}.pub`);
    return teraferma(value, abort.signal);
  };
  const api = () => {
    const value = token();
    if (!value || invalidToken) throw new Error(`Добавьте действующий API-ключ в настройках ${profile().name}.`);
    return clientFor(providerId(), value);
  };
  const glmKey = "glm54-tera";
  const glm = glmRental(await bb.storage.kv.get(glmKey), s => bb.storage.kv.set(glmKey, s),
    () => credentials.apiToken, abort.signal);
  const isolatedKey = "isolated-vast-benchmark";
  const isolated = isolatedBenchmark(await bb.storage.kv.get(isolatedKey), value => bb.storage.kv.set(isolatedKey, value), () => {
    if (!credentials.vastApiKey) throw new Error("Добавьте API-ключ Vast.ai в настройках между рабочими слотами.");
    return clientFor("vast", credentials.vastApiKey);
  });
  function resetBalance() {
    accountRequest = null;
    balance = null;
    balanceUnavailable = false;
    lastBalanceAttempt = null;
    unchangedBalancePolls = 0;
    invalidToken = false;
  }
  function updateCredentials(value: typeof credentials) {
    const previous = token();
    credentials = value;
    if (token() !== previous) resetBalance();
  }
  function readAccount(isBalancePoll = false) {
    if (accountRequest) return accountRequest;
    const client = api();
    lastBalanceAttempt = Date.now();
    const request = client.account().then(account => {
      if (accountRequest === request) {
        if (balance?.amount !== account.balance) unchangedBalancePolls = 0;
        else if (isBalancePoll) unchangedBalancePolls++;
        balance = { amount: account.balance, checkedAt: Date.now() };
        balanceUnavailable = false;
      }
      return account;
    }, error => {
      if (accountRequest === request) {
        if (isBalancePoll) unchangedBalancePolls = 0;
        if (authError(error)) invalidToken = true;
        balanceUnavailable = true;
      }
      throw error;
    }).finally(() => { if (accountRequest === request) accountRequest = null; });
    accountRequest = request;
    return request;
  }
  async function refreshBalance(force = false) {
    if (!token() || invalidToken || abort.signal.aborted) return;
    if (!force && (unchangedBalancePolls >= 2 || (lastBalanceAttempt !== null && Date.now() - lastBalanceAttempt < balanceInterval))) return;
    await readAccount(!force && Boolean(rental || legacyId)).catch(() => undefined);
  }
  function handleError(error: unknown) {
    if (authError(error)) invalidToken = true;
    message = describe(error);
  }
  const canStop = () => Boolean(rental && !rental.cancelPending && !rental.stopping && instance?.status !== "stopped"
    && (rental.id || rental.provider === "vast"));
  const syncPi = (value: Generation, engine: EngineProfile) => run("/usr/bin/python3", [
    piConfig, "--context", String(value.context), "--max-tokens", String(value.maxOutput),
    ...(engine === seppiaDflashProfile || engine === rosettaProfile ? ["--profile", engine] : []),
  ], { timeout: 5000 });

  async function persistMeter(id: number) {
    const inference = proxy.inference();
    if (meter?.id === id && meter.inference === inference && meter.gpu === gpuMetrics) return;
    const snapshot = { id, provider: providerId(), inference, gpu: gpuMetrics };
    await bb.storage.kv.set(meterKey, snapshot);
    meter = snapshot;
  }

  async function recordReceipt(current: Rental, stopped: Instance, reportedGpu: string | null, stoppedAt: number) {
    const provider = current.provider ?? defaultProvider;
    if (receipts.some(row => row.provider === provider && row.id === stopped.id && row.requestedAt === current.requestedAt)) return;
    const row: Receipt = {
      id: stopped.id, provider, requestedGpu: current.gpuModel ?? defaultGpu, reportedGpu,
      engine: current.engine ?? null, context: current.generation?.context ?? null,
      requestedAt: current.requestedAt, billingAt: current.billingAt ?? null, readyAt: current.readyAt ?? null, stoppedAt,
      reason: current.stopping === "manual" && current.failure ? "setup" : current.stopping ?? "external",
      rentalAmount: stopped.cost ?? null, trafficAmount: stopped.traffic ?? null, inference: proxy.inference(),
    };
    const next = [row, ...receipts].slice(0, maxReceipts);
    await bb.storage.kv.set(receiptsKey, next);
    receipts = next;
  }

  async function refreshReceiptCharges() {
    if (rental || legacyId || providerId() !== "vast") return readStatus();
    const receipt = receipts.find(row => row.provider === "vast");
    if (!receipt) return readStatus();
    try {
      const charges = await api().charges?.(receipt.id, receipt.billingAt ?? receipt.requestedAt, receipt.stoppedAt);
      if (charges) {
        const updated = { ...receipt, ...charges, chargesCheckedAt: Date.now() };
        const next = receipts.map(row => row === receipt ? updated : row);
        await bb.storage.kv.set(receiptsKey, next);
        receipts = next;
      }
      message = null;
    } catch (error) {
      message = authError(error) ? "Для чтения списаний Vast.ai нужны права billing_read."
        : "Не удалось обновить списания Vast.ai. Последние данные сохранены.";
    }
    return readStatus();
  }

  function sampleGpu(id: number, endpoint: SshEndpoint) {
    if (Date.now() - lastGpuAt < 8000) return;
    lastGpuAt = Date.now();
    const engine = rental?.engine;
    const probe = engine === seppiaDflashProfile || engine === "seppia"
      ? `; if mem=$(bash ${engineFiles[engine].remote}/start-cloud.sh --available-mib 2>/dev/null); then echo "available_mib=$mem"; fi` : "";
    const command = "nvidia-smi --query-gpu=power.draw,memory.used,memory.total,utilization.gpu,temperature.gpu --format=csv,noheader,nounits -i 0" + probe;
    void run("/usr/bin/ssh", [...sshArgs(endpoint.port, id, providerId()), "-S", socket, sshHost(endpoint), command], { timeout: 3000, signal: abort.signal })
      .then(({ stdout }) => {
        if (rental?.id !== id || rental.stopping || !isReady || rental.engine !== engine) return;
        gpuMetrics = readGpu(stdout.split("\n", 1)[0], gpuMetrics, Date.now()) ?? gpuMetrics;
        const available = readHostMemory(stdout);
        if (probe && available !== undefined) proxy.sampleMemory(available);
      }, () => { /* GPU telemetry is optional. */ });
  }
  function readStatus(): z.infer<typeof statusSchema> {
    const activity = proxy.activity();
    const billingAt = rental?.billingAt ?? null;
    const displayedInstance = instance ?? previousInstance;
    const { currency, dashboard, tokenSettings } = profile();
    const rubles = currency === "RUB";
    const balanceAmount = invalidToken ? null : balance?.amount ?? null;
    const totalBytes = weightSize(rental?.engine ?? selectedEngine);
    const bytesPerSecond = download && download.bytes < totalBytes && Date.now() - download.progressAt < downloadStallAfter
      ? download.bytesPerSecond : null;
    return {
      configured: Boolean(token()), invalidToken, ready: isReady, active: activity.active, provider: providerId(), currency, plan,
      gpuWatch: gpuWatch.status(),
      engine: rental && !rental.benchmark ? rental.engine ?? "strata" : null, selectedEngine, canUseStrata, metrics: rental?.engine === rosettaProfile ? proxy.llamaMetrics() : metrics,
      gpuModel: rental ? rental.gpuModel ?? defaultGpu : selectedGpu,
      generation: rental ? rental.generation ?? defaultGeneration : selectedGeneration(), nextContext: selectedGeneration().context, agentLimit: (rental?.engine ?? selectedEngine) === rosettaProfile ? 1 : agentLimit,
      inference: proxy.inference(), requestActivity: activity, gpu: gpuMetrics,
      phase: rental?.stopping || rental?.cancelPending ? "stopping" : !rental ? "off" : rental.benchmark ? "benchmark" : isReady ? "ready" : rental.verified ? "reconnecting" : instance?.status !== "running" ? "starting" : instance.workspace_ready === false ? "restoring" : "loading",
      canStop: canStop(), saving: Boolean(rental?.stopping && rental.verified && !rental.rebuild),
      download: download ? download.bytes / totalBytes : null,
      downloadMbps: bytesPerSecond == null ? null : bytesPerSecond * 8 / 1e6,
      downloadEtaSeconds: bytesPerSecond == null || !download ? null : Math.ceil((totalBytes - download.bytes) / bytesPerSecond),
      serverId: rental?.id ?? displayedInstance?.id ?? null,
      hourlyRub: rubles ? displayedInstance?.hourly ?? null : null, costRub: rubles ? displayedInstance?.cost ?? null : null,
      trafficRub: rubles ? displayedInstance?.traffic ?? null : null, balanceRub: rubles ? balanceAmount : null,
      hourlyAmount: displayedInstance?.hourly ?? null, costAmount: displayedInstance?.cost ?? null,
      trafficAmount: displayedInstance?.traffic ?? null, balanceAmount,
      balanceCheckedAt: invalidToken ? null : balance?.checkedAt ?? null, balanceUnavailable,
      billing: instance?.billing ?? null, billingAt, deadline: rental?.benchmark?.stopAt ?? (billingAt === null ? null : billingAt + hour),
      limitAt: rental?.limitAt ?? null,
      idleAt: rental && !rental.stopping && !rental.idleDisabled && activity.active === 0 && activity.lastActivity !== null ? activity.lastActivity + idle : null,
      idleDisabled: rental?.idleDisabled === true,
      message: rental?.failure ?? message ?? setupMessage ?? (instance?.note === "Сервер готов" && !isReady ? null : instance?.note) ?? instance?.stage_note ?? null, lastStop,
      lastReceipt: receipts.find(row => row.provider === providerId()) ?? null,
      dashboard: rubles && rental?.id ? `https://teraferma.io/kabinet/#server/${rental.id}` : dashboard,
      tokenSettings,
    };
  }
  async function stopLocal() {
    proxy.allow(false);
    isReady = false;
    connection?.abort();
    await connecting;
    if (tunnelEndpoint) await closeTunnel(tunnelEndpoint);
    tunnelEndpoint = null;
    healthFailures = 0;
  }
  function connect(endpoint: SshEndpoint, serverId: number, rebuild: boolean, openTunnel: boolean) {
    if (connecting || Date.now() - lastConnect < 20_000) return;
    lastConnect = Date.now();
    const controller = new AbortController();
    const engine = rental?.engine ?? "strata";
    const config = engineFiles[engine];
    const model = rental?.generation ?? defaultGeneration;
    const drafting = model.dflash ? "dflash2" : "off";
    const totalBytes = weightSize(engine);
    const launchArgs = `${engine === "strata" ? "" : "8098 "}${model.context} ${drafting}`;
    connection = controller;
    const signal = AbortSignal.any([controller.signal, abort.signal]);
    connecting = (async () => {
      const args = sshArgs(endpoint.port, serverId, providerId());
      const host = sshHost(endpoint);
      if (openTunnel) {
        if (tunnelEndpoint) await closeTunnel(tunnelEndpoint);
        else await closeTunnel(endpoint);
        tunnelEndpoint = null;
        healthFailures = 0;
      }
      if (signal.aborted) return;
      try {
        let retryStrata = false;
        if (rebuild) {
          const remote = (command: string) => run("/usr/bin/ssh", [...args, host, command], { timeout: 12000, signal });
          const { stdout } = await remote(inspectSetup(config.remote, drafting, engine));
          const [stage, received] = (stdout.trim().split("\n").at(-1) ?? "").split(" ");
          retryStrata = stage === "serve-failed" && engine === "strata" && rental?.verified === true;
          if (stage === "missing") {
            const scpArgs = args.map(arg => arg === "-p" ? "-P" : arg);
            const setupFiles = config.files.map(file => `${config.local}/${file}`);
            await run("/usr/bin/scp", [...scpArgs, ...setupFiles, `${host}:${config.remote}/`], { timeout: 120000, signal });
            await remote(beginSetup(config.remote, drafting, engine));
          }
          if (stage !== "ready" && !retryStrata) {
            if (!signal.aborted) {
              const bytes = /^\d+$/.test(received ?? "") ? Math.min(Number(received), totalBytes) : 0;
              if (stage === "preparing") trackDownload(bytes);
              else download = null;
              if (stage === "failed") setupFailure = "Модель завершила подготовку с ошибкой. Аренда останавливается.";
              else if (stage === "serve-failed") setupFailure = `Движок ${engine === rosettaProfile ? "Rosetta" : "Qwen"} завершился с ошибкой. Аренда останавливается.`;
              else if (bytes >= totalBytes) setupMessage = "Основные веса скачаны. Движок завершает подготовку.";
              else if (bytes > 0) setupMessage = `Основные веса: ${gigabytes.format(bytes / 1e9)} из ${gigabytes.format(totalBytes / 1e9)} ГБ.`;
              else setupMessage = "Загружаем файлы модели.";
            }
            return;
          }
          setupMessage = null;
          download = null;
        }
        await run("/usr/bin/ssh", [...args, host, `bash ${config.remote}/start-cloud.sh ${launchArgs}${retryStrata ? " retry" : ""}`], { timeout: 16000, signal });
        if (openTunnel) {
          await run("/usr/bin/ssh", [...args, "-M", "-S", socket, "-fNT", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${tunnelPort}:127.0.0.1:8098`, host], { timeout: 15000, signal });
          tunnelEndpoint = endpoint;
        }
      } catch {
        if (!signal.aborted) message = rental?.verified ? "BB повторит проверку соединения с Qwen4." : "Не удалось запустить модель или подключить SSH. BB повторит подключение.";
      }
    })().finally(() => { connecting = null; connection = null; });
  }
  async function checkConnection(current: Rental, hostId: number, endpoint: SshEndpoint) {
    if (tunnelEndpoint?.port !== endpoint.port || tunnelEndpoint.host !== endpoint.host) {
      if (proxy.activity().active) return;
      isReady = false;
      proxy.allow(false);
      connect(endpoint, hostId, current.rebuild === true, true);
      return;
    }
    if (await ready((current.generation ?? defaultGeneration).context, abort.signal, current.engine === seppiaDflashProfile && !isReady, current.engine)) {
      healthFailures = 0;
      if (!hasBeenReady) {
        if (!current.verified) await store({ ...current, verified: true, readyAt: Date.now() });
        hasBeenReady = true;
        proxy.reset();
        proxy.arm();
      }
      proxy.allow(true, current.engine ?? "strata");
      isReady = true;
      sampleGpu(hostId, endpoint);
      if (current.engine === rosettaProfile) return;
      if (Date.now() - lastMetricsAt >= 8000) {
        lastMetricsAt = Date.now();
        const seppia = current.engine !== undefined && current.engine !== "strata";
        try {
          const response = await fetch(`http://127.0.0.1:${tunnelPort}${seppia ? "/v1/stats" : "/metrics"}`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]) });
          if (response.ok) {
            const body = await response.json();
            if (seppia) {
              const last = metricsSchema.safeParse(body.last_request);
              if (last.success && last.data.generated_tokens > 0) metrics = last.data;
            } else {
              const latest = strataMetricsSchema.safeParse(body).data?.requests[0];
              const reading = strataRequestSchema.safeParse(latest).data;
              if (reading && reading.decode_ms > 0 && reading.engine_generated > 0) {
                const { prompt_total, prompt_read, prompt_ms } = reading;
                const reused = prompt_total != null && prompt_read != null && prompt_read <= prompt_total
                  && (reading.reused ?? 0) <= prompt_total && reading.finish !== "cancel"
                  ? Math.max(prompt_total - prompt_read, reading.reused ?? 0) : undefined;
                metrics = { decode_tok_s: Math.max(0, reading.engine_generated - 1) * 1000 / reading.decode_ms,
                  ttft_s: reading.first_engine_token_s, generated_tokens: reading.engine_generated,
                  prefill_s: prompt_ms == null ? undefined : prompt_ms / 1000, prompt_tokens: prompt_total ?? undefined,
                  reused_tokens: reused };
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
    proxy.setUnavailable("BB восстанавливает SSH-туннель к модели.");
    if (!await tunnelIsRunning(endpoint, abort.signal)) {
      if (abort.signal.aborted) return;
      tunnelEndpoint = null;
      lastConnect = 0;
      connect(endpoint, hostId, current.rebuild === true, true);
      return;
    }
    if (!proxy.activity().active && !abort.signal.aborted) {
      connect(endpoint, hostId, current.rebuild === true, false);
    }
  }
  async function sendStop(current: Rental) {
    if (!current.id || Date.now() - (current.stopAttemptedAt ?? 0) < stopRetryDelay) return;
    await store({ ...current, stopAttemptedAt: Date.now() });
    await api().stop(current.id, current.verified === true && !current.rebuild, current.label);
  }

  async function requestStop(reason: "manual" | "idle" | "setup" | "network" | "limit") {
    const current = rental;
    if (!current || !canStop()) return;
    if (!current.id) {
      if (reason === "manual" || reason === "limit") await store({ ...current, cancelPending: true, stopping: reason });
      return;
    }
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
    if ((!rental && !legacyId) || !token() || invalidToken || abort.signal.aborted) return;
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
    const deadline = rental.benchmark?.stopAt ?? rental.limitAt;
    if (deadline !== undefined && Date.now() >= deadline && canStop()) await requestStop("limit");
    if (!rental) return;
    if (!rental.id) {
      const active = (await client.list(rental.label)).filter(srv => rental?.provider === "vast" || matching(srv) && srv.gpu === (rental?.gpuModel ?? defaultGpu));
      const requestTime = rental.requestedAt;
      const found = active.filter(srv => rental?.provider === "vast" || srv.created_at == null || Date.parse(srv.created_at) >= requestTime - 10_000);
      if (found.length === 1) {
        await store({ ...rental, id: found[0].id, ...(rental.cancelPending && { stopping: rental.stopping ?? "manual" as const }) });
      }
      else if (active.length === 0 && Date.now() - requestTime > pendingWait) {
        await store(null);
        message = "Провайдер не создал сервер. Можно повторить запуск.";
      }
      return;
    }
    const previousGpu = instance?.id === rental.id ? instance.gpu ?? null : null;
    instance = await client.get(rental.id, rental.label);
    if (meterId !== rental.id) {
      meterId = rental.id;
      proxy.setInference(emptyInference);
      gpuMetrics = null;
      lastGpuAt = 0;
    }
    message = null;
    if (instance.status === "stopped" && instance.billing !== true) {
      const stopped = instance;
      const stoppedAt = Date.now();
      const retryOffer = rental.stopping === "network" && !rental.retriedNetwork && rental.billingAt === undefined
        && stopped.cost === 0 && stopped.traffic === 0 ? rental.offerId : undefined;
      const minMbps = rental.minMbps;
      const sessionCeiling = rental.sessionCeiling;
      const limitAt = rental.limitAt;
      const engine = rental.engine;
      const retryGpu = rental.gpuModel ?? defaultGpu;
      const previousGeneration = rental.generation ?? defaultGeneration;
      updatePower(false);
      await stopLocal();
      await persistMeter(stopped.id).catch(() => undefined);
      await recordReceipt(rental, stopped, stopped.gpu ?? previousGpu, stoppedAt);
      previousInstance = stopped;
      lastStop = rental.stopping === "manual" || rental.stopping === "idle" ? rental.stopping : null;
      const networkFailure = `Скорость сети оказалась ниже ${minMbps} Мбит/с. Сервер остановлен.`;
      message = rental.stopping === "network" ? networkFailure : rental.failure ?? stopped.error ?? null;
      await store(null);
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
          await start({ rebuild: true, minMbps, engine, sessionCeiling, limitAt }, retryOffer, previousGeneration, retryGpu);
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
    if (rental.spend) {
      // Include at least the quoted cold download. Some providers only report
      // charges after termination, so always retain a local time-based cutoff.
      const { amount, hourly, download } = rental.spend;
      const traffic = Math.max(download, instance.traffic ?? 0);
      const rate = Math.max(hourly, instance.hourly ?? 0);
      const cutoff = rental.requestedAt + Math.floor((amount - traffic) / rate * hour);
      if ((instance.cost ?? 0) + traffic >= amount || Date.now() >= cutoff) {
        await requestStop("limit");
        return;
      }
      if (cutoff < (rental.limitAt ?? Infinity)) await store({ ...rental, limitAt: cutoff });
    }
    if (!rental.verified && ((instance.gpu && instance.gpu !== (rental.gpuModel ?? defaultGpu)) || instance.gpu_count != null && instance.gpu_count !== 1)) {
      setupFailure = `Параметры выданной GPU отличаются от заказа на одну ${gpuProfiles[rental.gpuModel ?? defaultGpu].label}. Аренда останавливается.`;
      await requestStop("setup");
      return;
    }
    const mbps = instance.specs?.net_down_mbps;
    if (rental.minMbps && !rental.stopping && !rental.verified && mbps != null && mbps < rental.minMbps) {
      await requestStop("network");
      return;
    }
    if (rental.provider === "vast" && instance.error) setupFailure = instance.error;
    if (setupFailure) {
      await requestStop("setup");
      return;
    }
    if (rental.benchmark) {
      const { minutes, maxUsd, downloadUsd } = rental.benchmark;
      if (instance.hourly != null && instance.hourly * minutes / 60 + downloadUsd > maxUsd) {
        await requestStop("limit");
      }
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
    if (access && (rental.provider !== "vast" || instance.gpu && instance.gpu_count === 1)) {
      await checkConnection(rental, instance.id, access);
    }
    const started = rental.billingAt;
    if (started && !lateReminder && Date.now() >= started + hour - 300_000 && Date.now() < started + hour) {
      lateReminder = true;
      speak("Через пять минут пройдёт час аренды GPU.");
    }
    if (started && !expiryReminder && Date.now() >= started + hour) {
      expiryReminder = true;
      speak("Прошёл час аренды GPU.");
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
  settings.onChange(value => { updateCredentials(value); void refreshBalance(); poll(); });

  const prices = await openPriceHistory(bb.storage);
  const scanDeals = dealScanner((provider, gpu, disk, minMbps, gb, hours) =>
    clientFor(provider).compatibleOffers(gpu, disk, minMbps, gb, hours), prices);
  const priceProfile = () => ({
    engine: selectedEngine, plan, minMbps: defaultMinMbps,
    downloadGb: (engine: EngineProfile) => downloadSize(engine, generationFor(engine, generation)),
  });
  const gpuWatch = await createGpuWatch(bb, scanDeals, priceProfile, abort.signal);
  const priceHistory = () => prices.report(priceProfile());

  function gpuDeals(options: z.infer<typeof dealOptions> | null) {
    const model = generationFor(selectedEngine, { ...generation, dflash: options?.dflash ?? generation.dflash });
    return scanDeals({ engine: selectedEngine, plan: options?.plan ?? plan, minMbps: defaultMinMbps,
      downloadGb: downloadSize(selectedEngine, model) });
  }

  async function compareProviders(options: z.infer<typeof comparisonOptions> | null) {
    const currentPlan = plan;
    const gpuModel = selectedGpu;
    const usdRub = currentPlan.usdRub ?? defaultUsdRub;
    const minMbps = options?.minMbps ?? defaultMinMbps;
    const model = generationFor(selectedEngine, { ...generation, dflash: options?.dflash ?? generation.dflash });
    const downloadGb = downloadSize(selectedEngine, model);
    const billedHours = (currentPlan.workMinutes + currentPlan.setupMinutes) / 60;
    const quotes = await Promise.all(providerSchema.options.map(async provider => {
      try {
        const catalog = await clientFor(provider).compatibleOffers(gpuModel, diskGb, minMbps, downloadGb, billedHours);
        const cap = spendingLimit(currentPlan, provider);
        const [offer] = selectHosts(catalog.filter(o => sessionCost(o, billedHours) <= cap + 1e-9),
          billedHours, currentPlan.hostPremiumPct).ranked;
        if (!offer && catalog.length) return { provider, costs: null, problem: "Спринт превышает лимит расходов." };
        if (!offer) return { provider, costs: null, problem: "Свободных машин под этот профиль нет." };
        const rate = providerProfiles[provider].currency === "RUB" ? 1 : usdRub;
        const hourlyRub = offer.hourly * rate;
        const downloadRub = offer.download * rate;
        const { session, month } = estimateSprint(billedHours, currentPlan.sessionsPerWeek, hourlyRub, downloadRub);
        return { provider, costs: { hourlyRub, downloadRub, sessionRub: session, monthRub: month }, problem: null };
      } catch {
        return { provider, costs: null, problem: "Каталог временно недоступен." };
      }
    }));
    return { gpuModel, plan: currentPlan, usdRub, minMbps, checkedAt: Date.now(), quotes };
  }

  async function prepareStart(options: StartOptions | null, model: Generation, gpu = selectedGpu, excludedOffer?: number, allowPublicQuote = false) {
    if (rental || legacyId || glm.status().lease) throw new Error("BB уже управляет арендой GPU.");
    if (providerId() === "vast" && isolated.hasLease()) throw new Error("Сначала завершите отдельный стенд Vast.ai.");
    if (!listening) throw new Error("BB ещё запускает локальный API. Повторите через несколько секунд.");
    const engine = engineFor(options);
    model = generationFor(engine, model);
    if (!supportsContext(engine, model.context)) throw new Error("Для окна больше 200K выберите Strata или Seppia · DFlash2.");
    if (!supportsGpu(engine, gpu)) throw new Error("Seppia работает на RTX 4090, профиль DFlash2 также на RTX 3090. Для остальных карт выберите Strata.");
    const hardware = gpuProfiles[gpu];
    const config = engineFiles[engine];
    const benchmark = options?.benchmark;
    const paths = benchmark ? [key] : [key, piConfig, ...config.files.map(file => `${config.local}/${file}`)];
    try { await Promise.all(paths.map(file => access(file))); }
    catch { throw new Error("Не готовы SSH-ключ или файлы запуска. Выполните ./install.sh из rentgpu-fast перед арендой."); }
    const publicQuote = allowPublicQuote && (!token() || invalidToken);
    const client = publicQuote ? clientFor(providerId()) : api();
    const minMbps = options?.minMbps ?? defaultMinMbps;
    const downloadGb = downloadSize(engine, model);
    const currentPlan = plan;
    const billedHours = (benchmark?.minutes ?? (currentPlan.workMinutes + currentPlan.setupMinutes)) / 60;
    const [existing, catalog, account, sshKeySet] = await Promise.all([
      publicQuote ? [] : client.list(),
      client.compatibleOffers(gpu, diskGb, minMbps, downloadGb, billedHours),
      publicQuote ? null : readAccount(),
      publicQuote ? undefined : client.verifySshKey?.(),
    ]);
    if (providerId() === "vast" ? existing.length > 0 : existing.some(matching)) throw new Error("В кабинете уже есть аренда RentGPU Fast или совместимой GPU. Проверьте её перед новым запуском.");
    if (account && (!account.verified || !(sshKeySet ?? account.sshKeySet))) throw new Error(`Проверьте SSH-ключ в настройках ${profile().name}.`);
    const cap = benchmark ? Infinity : spendingLimit(currentPlan, providerId());
    const offers = catalog.filter(offer => offer.id !== excludedOffer
      && sessionCost(offer, billedHours) <= Math.min(cap, options?.sessionCeiling ?? Infinity) + 1e-9);
    if (!offers.length && options?.sessionCeiling !== undefined) throw new Error("Нет другой машины в пределах исходной цены спринта с доплатой.");
    if (!offers.length && catalog.length) throw new Error("Спринт превышает лимит расходов. Сократите время или выберите другую GPU.");
    const rubles = profile().currency === "RUB";
    const rateLimit = rubles ? ` до ${hardware.hourlyCap} ₽/ч` : "";
    if (!offers.length) throw new Error(`Свободной ${hardware.label} от ${minMbps} Мбит/с${rateLimit} с указанными тарифами сейчас нет.`);
    const costForFirstHour = (offer: (typeof offers)[number]) => offer.hourly + offer.download;
    const eligible = publicQuote ? offers : offers.filter(offer => account && costForFirstHour(offer) <= account.balance
      && (!benchmark || sessionCost(offer, billedHours) <= benchmark.maxUsd));
    const selection = selectHosts(eligible, billedHours, currentPlan.hostPremiumPct, account?.balance);
    // Benchmark retries already have a separate, explicit hard budget.
    const ranked = benchmark ? eligible : selection.ranked;
    const preferred = ranked.find(offer => offer.id === options?.preferOffer);
    if (options?.preferOffer && !preferred) throw new Error("Выбранный хост недоступен или превышает лимит цены, доплаты либо баланса.");
    const affordable = preferred ? [preferred, ...ranked.filter(offer => offer !== preferred)] : ranked;
    const best = affordable[0] ?? offers.reduce((lowest, offer) => costForFirstHour(offer) < costForFirstHour(lowest) ? offer : lowest);
    const firstHour = costForFirstHour(best);
    const costs = estimateSprint(billedHours, currentPlan.sessionsPerWeek, best.hourly, best.download);
    const estimate = rubles ? `${Math.ceil(firstHour)} ₽` : `$${(Math.ceil(firstHour * 100) / 100).toFixed(2)}`;
    const problem = publicQuote ? `Котировка из каталога. Подключите аккаунт ${profile().name} перед запуском.`
      : affordable.length ? null : benchmark ? "В пределах бюджета замера сейчас нет подходящей машины."
        : `Для часа аренды и загрузки весов нужно около ${estimate} на балансе.`;
    return { client, engine, minMbps, affordable, sessionCeiling: Math.min(selection.ceiling, cap, options?.sessionCeiling ?? Infinity), preview: {
      provider: providerId(), plan: currentPlan,
      estimate: { ...costs, coversSession: account ? account.balance >= costs.session : null },
      offer: { id: best.id, hourly: best.hourly, diskHourly: best.diskHourly, networkMbps: best.networkMbps,
        specs: best.specs, reliability: best.reliability, premium: Math.max(0, costs.session - selection.minimum),
        trafficRate: best.trafficRate, downloadGb, download: best.download, firstHour, checkedAt: Date.now(),
        ...(rubles && { hourlyRub: best.hourly, diskHourlyRub: best.diskHourly, downloadRub: best.download, firstHourRub: firstHour }) },
      problem,
    } };
  }

  async function start(options: StartOptions | null, excludedOffer?: number, model = generation, gpu = selectedGpu) {
    if (rental || legacyId) return readStatus();
    model = generationFor(engineFor(options), model);
    const { client, engine, minMbps, affordable, sessionCeiling, preview } = await prepareStart(options, model, gpu, excludedOffer);
    if (preview.problem) throw new Error(preview.problem);
    const benchmark = options?.benchmark;
    if (!benchmark) {
      await syncPi(model, engine);
      proxy.setGeneration(model);
    }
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
    const provider = providerId();
    const amount = benchmark ? Infinity : spendingLimit(preview.plan, provider);
    const planDeadline = options?.limitAt ?? (!benchmark && preview.plan.stopAfterPlan
      ? Date.now() + (preview.plan.workMinutes + preview.plan.setupMinutes) * 60_000 : Infinity);
    for (const offer of affordable.slice(0, 5)) {
      const label = `rentgpu-fast-${randomUUID()}`;
      const requestedAt = Date.now();
      const limitAt = Math.min(planDeadline, requestedAt + Math.floor((amount - offer.download) / offer.hourly * hour));
      if (limitAt <= requestedAt) {
        await store(null);
        throw new Error("Лимит аренды исчерпан.");
      }
      const pending: Rental = {
        requestedAt, minMbps, rebuild: true, offerId: offer.id, generation: model, gpuModel: gpu,
        ...(Number.isFinite(limitAt) && { limitAt }),
        ...(Number.isFinite(amount) && { spend: { amount, hourly: offer.hourly, download: offer.download } }),
        ...(benchmark ? { benchmark: { ...benchmark, stopAt: requestedAt + benchmark.minutes * 60_000, downloadUsd: offer.download } } : { engine, sessionCeiling }),
        provider, ...(provider === "vast" && { label }),
        ...(excludedOffer !== undefined && { retriedNetwork: true }),
      };
      await store(pending);
      try {
        const id = await client.start(offer.id, diskGb, false, label);
        await store({ ...pending, id });
        return;
      } catch (error) {
        if (error instanceof RentalProviderError && error.offerUnavailable) {
          message = `Машину уже заняли. Пробуем следующее предложение ${gpuProfiles[gpu].label}.`;
          continue;
        }
        if (error instanceof RentalProviderError && error.status < 500 && ![408, 409, 429].includes(error.status)) await store(null);
        throw error;
      }
    }
    await store(null);
    throw new Error(`Доступные ${gpuProfiles[gpu].label} уже заняли. Можно повторить поиск.`);
  }
  const safely = async (operation: () => Promise<unknown>) => exclusive(async () => {
    try { await operation(); } catch (error) { handleError(error); }
    return readStatus();
  });
  async function saveGeneration(value: Generation) {
    if ((rental?.engine ?? selectedEngine) === rosettaProfile) throw new Error("У Rosetta фиксированные настройки. Параметры Qwen сохранены отдельно.");
    if (rental) {
      if (!rental.verified || rental.stopping || rental.cancelPending || rental.benchmark) {
        throw new Error("Лимит генерации можно изменить после готовности сервера.");
      }
      const current = rental.generation ?? defaultGeneration;
      if (value.context !== current.context || value.dflash !== current.dflash || value.temperature !== current.temperature) {
        throw new Error("Во время аренды можно изменить только лимит генерации. Остальные параметры доступны между арендами.");
      }
      const next = withContext({ ...generation, maxOutput: value.maxOutput, adaptive: value.adaptive, reasoningEffort: value.reasoningEffort, reasoningBudget: value.reasoningBudget }, generation.context);
      await syncPi(value, rental.engine ?? selectedEngine);
      await store({ ...rental, generation: value });
      proxy.setGeneration(value);
      await bb.storage.kv.set(optionsKey, next);
      generation = next;
      message = null;
      return;
    }
    if (legacyId) throw new Error("Изменить параметры можно между арендами.");
    if (selectedEngine === seppiaDflashProfile) value = { ...withContext(value, generation.context), dflash: generation.dflash };
    const model = generationFor(selectedEngine, value);
    await syncPi(model, selectedEngine);
    await bb.storage.kv.set(optionsKey, value);
    generation = value;
    proxy.setGeneration(model);
    message = null;
  }
  async function configure(provider: RentalProviderId, value: string) {
    if (provider === "teraferma" && glm.status().lease) throw Error("Сначала завершите GLM.");
    if (provider !== providerId()) throw new Error("Сначала выберите провайдера аренды.");
    if (provider === "vast" && isolated.hasLease()) throw new Error("Остановите отдельный стенд Vast.ai перед сменой ключа.");
    const client = clientFor(provider, value);
    const account = await client.account();
    if (!account.verified || !(await client.verifySshKey?.() ?? account.sshKeySet)) {
      throw new Error(`Добавьте открытый SSH-ключ в настройках ${profile().name}.`);
    }
    const next = provider === "vast" ? { vastApiKey: value } : { apiToken: value };
    await settings.experimental_set(next);
    updateCredentials({ ...credentials, ...next });
    resetBalance();
    balance = { amount: account.balance, checkedAt: Date.now() };
    lastBalanceAttempt = Date.now();
    message = null;
    poll();
  }
  bb.rpc.register(rpcContract, {
    glm_quote: glm.offers,
    glm_status: async () => glm.status(),
    glm_start: p => exclusive(async () => {
      if (rental || legacyId || isolated.hasLease()) throw Error("Уже есть активная аренда.");
      if (!listening) throw Error("Служба RentGPU ещё не готова.");
      return glm.start(p);
    }),
    glm_stop: p => exclusive(async () => {
      const result = await glm.stop(p.requestedAt);
      if (!result.lease) updatePower(false);
      return result;
    }),
    glm_receipt: () => exclusive(glm.receipt),
    status: readStatus,
    refresh_balance: async () => { await refreshBalance(true); return readStatus(); },
    refresh_receipt: () => exclusive(refreshReceiptCharges),
    configure: value => safely(() => configure(defaultProvider, value)),
    configure_vast: value => safely(() => configure("vast", value)),
    set_provider: provider => safely(async () => {
      if (rental || legacyId) throw new Error("Выбрать провайдера можно между арендами.");
      if (provider === selectedProvider) return;
      await bb.storage.kv.set(providerKey, provider);
      selectedProvider = provider;
      resetBalance();
      previousInstance = null;
      meterId = undefined;
      meter = undefined;
      gpuMetrics = null;
      proxy.setInference(emptyInference);
      lastStop = null;
      message = null;
      void refreshBalance();
    }),
    set_gpu: gpu => safely(async () => {
      if (rental || legacyId) throw new Error("Выбрать карту можно между арендами.");
      await bb.storage.kv.set(gpuModelKey, gpu);
      selectedGpu = gpu;
      message = null;
    }),
    set_engine: engine => safely(async () => {
      if (rental || legacyId) throw new Error("Выбрать профиль можно между арендами.");
      const model = generationFor(engine, generation);
      await syncPi(model, engine);
      await bb.storage.kv.set(engineKey, engine);
      selectedEngine = engine;
      proxy.setGeneration(model);
      message = null;
    }),
    set_plan: value => safely(async () => {
      if (rental || legacyId) throw new Error("План спринтов можно изменить между арендами.");
      await bb.storage.kv.set(planKey, value);
      plan = value;
      message = null;
    }),
    set_context: context => safely(async () => {
      if (selectedEngine !== seppiaDflashProfile) return saveGeneration(withContext(generation, context));
      const next = seppiaContextSchema.safeParse(context);
      if (!next.success) throw new Error("Для Seppia · DFlash2 доступны окна 200K, 400K и 1M.");
      const model = profileGeneration(selectedEngine, generation, next.data);
      if (!rental && !legacyId) await syncPi(model, selectedEngine);
      await bb.storage.kv.set(seppiaContextKey, next.data);
      seppiaContext = next.data;
      if (!rental && !legacyId) proxy.setGeneration(model);
      message = null;
    }),
    set_agent_limit: limit => safely(async () => {
      if ((rental?.engine ?? selectedEngine) === rosettaProfile) throw new Error("Rosetta обрабатывает запросы по одному.");
      await bb.storage.kv.set(agentLimitKey, limit);
      agentLimit = limit;
      proxy.setAgentLimit(limit);
      message = null;
    }),
    generation: value => safely(() => saveGeneration(value)),
    compare_providers: compareProviders,
    gpu_deals: gpuDeals,
    gpu_price_history: priceHistory,
    set_gpu_watch: async enabled => { await gpuWatch.setEnabled(enabled); return readStatus(); },
    preflight: options => exclusive(async () => {
      try { return (await prepareStart(options, { ...generation, dflash: options?.dflash ?? generation.dflash }, selectedGpu, undefined, true)).preview; }
      catch (error) {
        if (authError(error)) invalidToken = true;
        return { provider: providerId(), offer: null, plan, estimate: null, problem: describe(error) };
      }
    }),
    start: options => safely(() => start(options)),
    start_benchmark: benchmark => safely(async () => {
      if (providerId() !== "vast") throw new Error("Для замера выберите Vast.ai.");
      const model = withContext({ ...generation, dflash: benchmark.dflash ?? true }, 204800);
      await start({ rebuild: true, minMbps: benchmark.minMbps, benchmark }, undefined, model, defaultGpu);
    }),
    benchmark_access: async () => {
      if (!rental?.benchmark || !rental.label) return null;
      const ready = !rental.stopping && !rental.cancelPending && instance?.id === rental.id && instance?.status === "running"
        && instance.gpu === defaultGpu && instance.gpu_count === 1;
      return { id: rental.id ?? null, label: rental.label, stopAt: rental.benchmark.stopAt,
        ssh: ready ? instance?.access?.ssh ?? null : null };
    },
    start_isolated_benchmark: input => exclusive(async () => {
      if (glm.status().lease) throw Error("Активна GLM.");
      if (rental && providerId() === "vast") return { ...isolated.status(), message: "BB уже управляет рабочей арендой Vast.ai." };
      return isolated.start(input);
    }),
    isolated_benchmark_status: isolated.status,
    stop_isolated_benchmark: isolated.stop,
    refresh_isolated_benchmark_receipt: isolated.refreshReceipt,
    attach: ({ id, minMbps, engine = "strata" }) => safely(async () => {
      if (glm.status().lease) throw Error("Активна GLM.");
      if (rental) throw new Error("BB уже управляет арендой Терафермы.");
      if (providerId() !== defaultProvider) throw new Error("Подключение существующего сервера доступно для Терафермы.");
      const model = generationFor(engine, generation);
      if (!supportsContext(engine, model.context)) throw new Error("Для окна больше 200K выберите Strata или Seppia · DFlash2.");
      const current = await api().get(id);
      const created = Date.parse(current.created_at ?? "");
      const gpu = gpuModelSchema.safeParse(current.gpu);
      if (!gpu.success || !matching(current) || !Number.isFinite(created) || Date.now() - created > 900_000) throw new Error("Подключить можно недавно созданную аренду поддерживаемой GPU с PyTorch.");
      if (!supportsGpu(engine, gpu.data)) throw new Error("Seppia работает на RTX 4090, профиль DFlash2 также на RTX 3090. Для остальных карт выберите Strata.");
      const config = engineFiles[engine];
      await Promise.all([access(key), ...config.files.map(file => access(`${config.local}/${file}`))]);
      await syncPi(model, engine);
      proxy.setGeneration(model);
      await store({ id, requestedAt: created, rebuild: true, minMbps, engine, generation: model, gpuModel: gpu.data });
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
  bb.cli.register(rentalCli(readStatus, () => receipts, () => compareProviders(null), () => gpuDeals(null), priceHistory));
  bb.background.service("qwen-session", {
    async start(signal) {
      if (old.success) await closeTunnel({ ...legacyEndpoint, port: old.data.port }, oldSocket);
      await proxy.listen();
      if (rental?.verified) proxy.setUnavailable("BB восстанавливает SSH-туннель к модели.");
      else if (rental) proxy.setUnavailable("Модель готовится. Статус запуска виден в панели RentGPU Fast.");
      listening = true;
      void refreshBalance();
      try {
        while (!signal.aborted) {
          poll();
          isolated.poll();
          if (glm.status().lease) await exclusive(async () => {
            updatePower(true);
            await glm.poll();
            if (!glm.status().lease) updatePower(false);
          });
          if (rental || legacyId) void refreshBalance();
          await sleep(3500, undefined, { signal }).catch(() => undefined);
        }
      } finally {
        listening = false;
        proxy.close();
      }
    },
  });
  bb.onDispose(async () => { glm.close(); abort.abort(); updatePower(false); await stopLocal(); });
}
