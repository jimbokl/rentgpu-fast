import { z } from "zod";

export const dashboard = "https://teraferma.io/kabinet/#servers";
export const tokenSettings = "https://teraferma.io/kabinet/#settings";
export const gpu = "rtx-4090";
export const template = "pytorch";
export const diskGb = 80;
export const catalogCap = 70;
export const initialDownloadGb = 31.5;
const plannedHours = 4;
const api = "https://teraferma.io/api";

export const instanceSchema = z.object({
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
export type Instance = z.infer<typeof instanceSchema>;
const offerSchema = z.object({
  id: z.number().int().positive(), gpu: z.literal(gpu), num_gpus: z.literal(1), vram: z.number(),
  verified: z.boolean(), reliability: z.number(), disk: z.number(), cuda: z.coerce.number(),
  price: z.number().positive(), disk_rub: z.number().nonnegative().nullish(), net_down: z.number().nullish(), traffic_rub: z.number().nonnegative().nullish(),
});
type Offer = z.infer<typeof offerSchema>;

const expectedCost = (offer: Offer) => offer.price * plannedHours + (offer.traffic_rub ?? Infinity) * initialDownloadGb;

export class TerafermaError extends Error {
  readonly status: number;
  readonly saving: boolean;

  constructor(message: string, status: number, saving: boolean) {
    super(message);
    this.status = status;
    this.saving = saving;
  }

  get offerUnavailable() {
    return [400, 404, 409].includes(this.status) && /машин[ау].*(?:занял|занят|недоступ)|похожих свободных/i.test(this.message);
  }
}

export function teraferma(token: string, signal: AbortSignal) {
  async function request(path: string, body?: object): Promise<unknown> {
    const response = await fetch(`${api}${path}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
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
      return z.object({ verified: z.boolean(), ssh_key_set: z.boolean(), balance_rub: z.number() }).parse(await request("/account"));
    },
    async list() {
      return z.object({ instances: z.array(instanceSchema) }).parse(await request("/instances")).instances;
    },
    async compatibleOffers(disk = diskGb, minMbps = 0) {
      const catalog = z.object({ offers: z.array(z.unknown()) }).parse(await request(`/offers?gpu=${gpu}&count=1`));
      const offers = catalog.offers.flatMap(raw => {
        const offer = offerSchema.safeParse(raw);
        if (!offer.success) return [];
        const item = offer.data;
        const price = item.price + Math.max(0, disk - 60) * (item.disk_rub ?? 0);
        return item.verified && item.cuda >= 12.8 && item.disk >= disk && item.vram >= 24 && price <= catalogCap && (item.net_down ?? 0) >= minMbps ? [{ ...item, price }] : [];
      });
      offers.sort((a, b) => Math.round(expectedCost(a)) - Math.round(expectedCost(b)) || (b.net_down ?? 0) - (a.net_down ?? 0) || a.price - b.price || b.reliability - a.reliability);
      return offers;
    },
    async start(offerId: number, disk = diskGb, restore = true) {
      const payload = await request("/instances", { offer_id: offerId, template, disk, ws_restore: restore });
      return z.object({ id: z.number().int().positive() }).parse(payload).id;
    },
    async get(id: number) { return instanceSchema.parse(await request(`/instances/${id}`)); },
    async stop(id: number, save: boolean) {
      try {
        z.object({ ok: z.literal(true) }).parse(await request("/instances/stop", { id, save }));
      } catch (error) {
        if (!(error instanceof TerafermaError && error.status === 409 && error.saving)) throw error;
      }
    },
  };
}
