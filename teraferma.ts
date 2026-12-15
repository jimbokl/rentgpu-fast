import { z } from "zod";
import type { EngineProfile } from "./generation.ts";
import { metric, offersByCost, RentalProviderError, type Instance, type RentalProvider } from "./rental-provider.ts";

export const gpuModelSchema = z.enum(["rtx-3090", "rtx-4090", "rtx-5090"]);
export type GpuModel = z.infer<typeof gpuModelSchema>;
export const defaultGpu: GpuModel = "rtx-4090";
export const gpuProfiles = {
  "rtx-3090": { label: "RTX 3090", vram: 24, hourlyCap: 70 },
  "rtx-4090": { label: "RTX 4090", vram: 24, hourlyCap: 70 },
  "rtx-5090": { label: "RTX 5090", vram: 32, hourlyCap: 110 },
} as const;
export function supportsGpu(engine: EngineProfile, gpu: GpuModel) {
  return engine === "rosetta" || engine === "strata" || gpu === defaultGpu || (engine === "seppia-dflash2" && gpu === "rtx-3090");
}
export const template = "pytorch";
export const diskGb = 80;
export const weightsBytes = 30_881_001_760;
export const draftBytes = 790_328_424;
const api = "https://teraferma.io/api";

const instanceSchema = z.object({
  id: z.number().int().positive(),
  status: z.string(),
  gpu: z.string().optional(),
  gpu_count: z.number().optional(),
  template: z.string().optional(),
  stage_note: z.string().nullish(),
  note: z.string().nullish(),
  error: z.string().nullish(),
  created_at: z.string().nullish(),
  workspace_ready: z.boolean().optional(),
  billing: z.boolean().optional(),
  billing_since: z.string().nullish(),
  specs: z.object({ net_down_mbps: z.number().nullish() }).nullish(),
  price_rub_hour: z.number().nullish(),
  cost_rub: z.number().nullish(),
  traffic_rub: z.number().nullish(),
  access: z.object({ ssh: z.object({ host: z.string(), user: z.string(), port: z.coerce.number().int().min(1).max(65535) }).nullish() }).nullish(),
});
function normalizeInstance(raw: z.infer<typeof instanceSchema>): Instance {
  const { price_rub_hour, cost_rub, traffic_rub, access, ...instance } = raw;
  const ssh = access?.ssh;
  return {
    ...instance, hourly: price_rub_hour, cost: cost_rub, traffic: traffic_rub,
    access: ssh?.host === "teraferma.io" && ssh.user === "root" ? { ssh: { host: ssh.host, user: ssh.user, port: ssh.port } } : null,
  };
}
const offerSchema = z.object({
  id: z.number().int().positive(), gpu: gpuModelSchema, num_gpus: z.literal(1), vram: z.number(),
  verified: z.boolean(), reliability: z.number(), disk: z.number(), cuda: z.coerce.number(),
  mem_bw: metric, pcie: metric, ram: metric, cpu_cores: metric, cpu_ghz: metric, disk_bw: metric,
  price: z.number().positive(), disk_rub: z.number().nonnegative().nullish(), net_down: z.number().nullish(), traffic_rub: z.number().nonnegative().nullish(),
});
class TerafermaError extends RentalProviderError {
  readonly saving: boolean;

  constructor(message: string, status: number, saving: boolean) {
    super(message, status);
    this.saving = saving;
  }

  get offerUnavailable() {
    return [400, 404, 409].includes(this.status) && /машин[ау].*(?:занял|занят|недоступ)|похожих свободных/i.test(this.message);
  }
}

export function teraferma(token: string | undefined, signal: AbortSignal): RentalProvider {
  async function request(path: string, body?: object): Promise<unknown> {
    if (!token && !path.startsWith("/offers?")) throw new Error("Добавьте API-токен Терафермы.");
    const response = await fetch(`${api}${path}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { "Content-Type": "application/json" }) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]),
      redirect: "error",
    }).catch(() => { throw new Error("Тераферма не ответила. Проверяю состояние аренды."); });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const details = z.object({ error: z.string().optional(), saving: z.boolean().optional() }).safeParse(payload);
      const message = response.status === 401 ? "Токен Терафермы недействителен." : details.data?.error;
      throw new TerafermaError(message ?? `Тераферма ответила HTTP ${response.status}.`, response.status, details.data?.saving === true);
    }
    return payload;
  }
  return {
    async account() {
      const { verified, ssh_key_set, balance_rub } = z.object({ verified: z.boolean(), ssh_key_set: z.boolean(), balance_rub: z.number() }).parse(await request("/account"));
      return { verified, sshKeySet: ssh_key_set, balance: balance_rub };
    },
    async list() {
      return z.object({ instances: z.array(instanceSchema) }).parse(await request("/instances")).instances.map(normalizeInstance);
    },
    async compatibleOffers(gpu: GpuModel, disk: number, minMbps: number, downloadGb: number, billedHours = 4) {
      const catalog = z.object({ offers: z.array(z.unknown()) }).parse(await request(`/offers?gpu=${gpu}&count=1`));
      const profile = gpuProfiles[gpu];
      const extraDisk = Math.max(0, disk - 60);
      const offers = catalog.offers.flatMap(raw => {
        const offer = offerSchema.safeParse(raw);
        if (!offer.success || offer.data.gpu !== gpu) return [];
        const { id, verified, cuda, vram, net_down, reliability } = offer.data;
        const diskRate = extraDisk ? offer.data.disk_rub : 0;
        const trafficRate = offer.data.traffic_rub;
        if (!verified || cuda < 12.8 || vram < profile.vram || offer.data.disk < disk || net_down == null || net_down < minMbps || diskRate == null || trafficRate == null) return [];
        const diskHourly = extraDisk * diskRate;
        const hourly = offer.data.price + diskHourly;
        if (hourly > profile.hourlyCap) return [];
        const { mem_bw, pcie, ram, cpu_cores, cpu_ghz, disk_bw } = offer.data;
        const specs = { vramGiB: vram, memoryGBs: mem_bw, pcieGBs: pcie, ramGiB: ram,
          cpuCores: cpu_cores, cpuGHz: cpu_ghz, diskMBs: disk_bw };
        return [{ id, specs, reliability, networkMbps: net_down, hourly, diskHourly, trafficRate, download: trafficRate * downloadGb }];
      });
      return offersByCost(offers, billedHours);
    },
    async start(offerId: number, disk = diskGb, restore = true) {
      const payload = await request("/instances", { offer_id: offerId, template, disk, ws_restore: restore });
      return z.object({ id: z.number().int().positive() }).parse(payload).id;
    },
    async get(id: number) { return normalizeInstance(instanceSchema.parse(await request(`/instances/${id}`))); },
    async stop(id: number, save: boolean) {
      try {
        z.object({ ok: z.literal(true) }).parse(await request("/instances/stop", { id, save }));
      } catch (error) {
        if (!(error instanceof TerafermaError && error.status === 409 && error.saving)) throw error;
      }
    },
  };
}
