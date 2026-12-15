import { z } from "zod";
import { readFile } from "node:fs/promises";
import { gpuModelSchema, gpuProfiles, template, type GpuModel } from "./teraferma.ts";
import { metric, offersByCost, RentalProviderError, type Instance, type RentalProvider } from "./rental-provider.ts";

const api = "https://console.vast.ai/api";
const image = "vastai/base-image:cuda-12.8.1-auto";
const idSchema = z.number().int().positive();
const labelSchema = z.string().regex(/^rentgpu-fast-[a-f0-9-]{36}$/);
const offerSchema = z.object({
  id: idSchema, gpu_name: z.string(), num_gpus: z.literal(1), gpu_ram: z.number(),
  verification: z.literal("verified"), rentable: z.literal(true), rented: z.literal(false),
  cpu_arch: z.literal("amd64"), reliability2: z.number(), disk_space: z.number(),
  gpu_mem_bw: metric, pcie_bw: metric, cpu_ram: metric, gpu_max_power: metric,
  cpu_cores_effective: metric, cpu_ghz: metric, disk_bw: metric,
  cuda_max_good: z.number(), inet_down: z.number(), inet_down_cost: z.number().nonnegative(),
  search: z.object({ totalHour: z.number().positive(), diskHour: z.number().nonnegative() }),
});
const rowSchema = z.object({
  id: idSchema, label: z.string().nullish(), actual_status: z.string().nullish(), gpu_name: z.string().nullish(),
  num_gpus: z.number().nullish(), start_date: z.number().nonnegative().nullish(), inet_down: z.number().nullish(),
  dph_total: z.number().nonnegative().nullish(),
  ssh_host: z.string().nullish(), ssh_port: z.number().int().min(1).max(65535).nullish(),
});
const publicKeySchema = z.object({ public_key: z.string(), deleted_at: z.string().nullish() });
const launchErrorSchema = z.object({ error: z.string().optional(), msg: z.string().optional() });
const keyListSchema = z.array(publicKeySchema).or(z.object({ ssh_keys: z.array(publicKeySchema) }).transform(value => value.ssh_keys));
const chargesPageSchema = z.object({ success: z.literal(true), next_token: z.string().nullish(),
  results: z.array(z.object({ source: z.string().nullish(), type: z.string(), amount: z.number(),
    items: z.array(z.object({ type: z.string(), amount: z.number() })).nullish() })) });
const rentalChargeTypes = ["gpu", "disk"];
const trafficChargeTypes = ["bwd", "bwu"];
const supportedChargeTypes = new Set([...rentalChargeTypes, ...trafficChargeTypes]);
const gpuName = (name: string) => gpuModelSchema.safeParse(name.trim().toLowerCase().replace(/ +|_/g, "-")).data;
const hostPattern = /^ssh\d*\.vast\.ai$/i;

class VastOfferUnavailable extends RentalProviderError {
  get offerUnavailable() { return true; }
}

function rowToInstance(row: z.infer<typeof rowSchema>): Instance {
  const actual = row.actual_status;
  const failed = actual === "exited" || actual === "offline";
  // An existing Vast contract can still charge for disk when the container is stopped.
  return {
    id: row.id, label: row.label, gpu: row.gpu_name ? gpuName(row.gpu_name) ?? "unsupported" : undefined,
    gpu_count: row.num_gpus, template, status: actual === "running" ? "running" : "pending",
    error: failed ? "Контейнер Vast.ai завершился или хост отключился. Аренда останавливается." : null,
    created_at: row.start_date ? new Date(row.start_date * 1000).toISOString() : null,
    workspace_ready: actual === "running", billing: true,
    billing_since: row.start_date ? new Date(row.start_date * 1000).toISOString() : null,
    specs: { net_down_mbps: row.inet_down },
    hourly: row.dph_total,
    access: row.ssh_host && row.ssh_port && hostPattern.test(row.ssh_host)
      ? { ssh: { host: row.ssh_host, user: "root", port: row.ssh_port } } : null,
  };
}

export function vast(token: string | undefined, signal: AbortSignal, publicKeyPath: string): RentalProvider {
  async function request(path: string, method = "GET", body?: object, version = "v0"): Promise<unknown> {
    const key = path === "/bundles/" ? undefined : token;
    const response = await fetch(`${api}/${version}${path}`, {
      method, ...(body && { body: JSON.stringify(body) }),
      headers: { ...(key && { Authorization: `Bearer ${key}` }), ...(body && { "Content-Type": "application/json" }) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]), redirect: "error",
    }).catch(() => { throw new Error("Vast.ai не ответил. Состояние аренды пока неизвестно."); });
    if (!response.ok) {
      if (method === "PUT" && path.startsWith("/asks/") && [400, 404, 410].includes(response.status)) {
        const detail = launchErrorSchema.safeParse(await response.json().catch(() => null)).data;
        const code = /^error (\d{3}\/\d{1,6}):\s*(no_such_ask\b)?/.exec(detail?.msg ?? "");
        if (response.status === 410 || detail?.error === "no_such_ask" || code?.[2]) {
          throw new VastOfferUnavailable("Предложение Vast.ai больше недоступно.", response.status);
        }
        if (code?.[1]?.startsWith(`${response.status}/`)) {
          throw new RentalProviderError(`Vast.ai отклонил запрос аренды (${code[1]}).`, response.status);
        }
      }
      const message = response.status === 401 || response.status === 403
        ? "Проверьте API-ключ Vast.ai и его права." : `Vast.ai ответил HTTP ${response.status}.`;
      throw new RentalProviderError(message, response.status);
    }
    return response.json();
  }
  async function get(id: number, label?: string): Promise<Instance> {
    const ownedLabel = labelSchema.parse(label);
    const data = await request(`/instances/${id}/?owner=me`).catch(error => {
      if (error instanceof RentalProviderError && error.status === 404) return { instances: null };
      throw error;
    });
    const row = z.object({ instances: rowSchema.nullable() }).parse(data).instances;
    if (row === null) return { id, status: "stopped", billing: false };
    if (row.id !== id || row.label !== ownedLabel) throw new Error("Vast.ai вернул инстанс без метки этой аренды. Проверьте кабинет.");
    return rowToInstance(row);
  }
  return {
    async account() {
      const { balance, credit } = z.object({ balance: z.number(), credit: z.number().nullish() })
        .parse(await request("/users/current/"));
      return { verified: true, balance: credit ?? balance };
    },
    async charges(id, from, to) {
      const daySeconds = 86400;
      const startOfDay = (milliseconds: number) => Math.floor(milliseconds / (daySeconds * 1000)) * daySeconds;
      const params = new URLSearchParams({ limit: "100", format: "table", select_filters: JSON.stringify({
        day: { gte: startOfDay(from), lte: startOfDay(to) + daySeconds - 1 }, type: { in: ["instance"] },
      }) });
      const source = `instance-${id}`;
      const cursors = new Set<string>();
      while (true) {
        const page = chargesPageSchema.parse(await request(`/charges/?${params}`));
        const row = page.results.find(record => record.type === "instance" && record.source === source);
        if (row) {
          const items = row.items;
          if (!items?.length || items.some(item => !supportedChargeTypes.has(item.type))) {
            return { totalAmount: row.amount, rentalAmount: null, trafficAmount: null };
          }
          const sum = (types: string[]) => items.reduce((total, item) => total + (types.includes(item.type) ? item.amount : 0), 0);
          return { totalAmount: row.amount, rentalAmount: sum(rentalChargeTypes), trafficAmount: sum(trafficChargeTypes) };
        }
        if (!page.next_token) return null;
        if (cursors.has(page.next_token)) throw new Error("Vast.ai вернул повторяющуюся страницу списаний.");
        cursors.add(page.next_token);
        params.set("after_token", page.next_token);
      }
    },
    async verifySshKey() {
      const key = await readFile(publicKeyPath, "utf8");
      const [type, identity] = key.trim().split(/\s+/);
      if (type !== "ssh-ed25519" || !identity) return false;
      const keys = keyListSchema.parse(await request("/ssh/"));
      return keys.some(item => item.deleted_at == null && item.public_key.trim().split(/\s+/).slice(0, 2).join(" ") === `${type} ${identity}`);
    },
    async list(label) {
      const params = new URLSearchParams({ limit: "25" });
      if (label) params.set("select_filters", JSON.stringify({ label: { eq: labelSchema.parse(label) } }));
      const instances: Instance[] = [];
      const cursors = new Set<string>();
      while (true) {
        const page = z.object({ instances: z.array(rowSchema), next_token: z.string().nullish() })
          .parse(await request(`/instances/?${params}`, "GET", undefined, "v1"));
        instances.push(...page.instances
          .filter(row => label ? row.label === label : labelSchema.safeParse(row.label).success)
          .map(rowToInstance));
        if (!page.next_token) return instances;
        if (cursors.has(page.next_token)) throw new Error("Vast.ai вернул повторяющуюся страницу инстансов.");
        cursors.add(page.next_token);
        params.set("after_token", page.next_token);
      }
    },
    async compatibleOffers(gpu: GpuModel, disk, minMbps, downloadGb, billedHours = 4) {
      const profile = gpuProfiles[gpu];
      const data = await request("/bundles/", "POST", {
        type: "on-demand", allocated_storage: disk, limit: 150, order: [["dph_total", "asc"]],
        gpu_name: { eq: profile.label }, num_gpus: { eq: 1 }, verified: { eq: true },
        rentable: { eq: true }, rented: { eq: false }, disk_space: { gte: disk },
        inet_down: { gte: minMbps }, cuda_max_good: { gte: 12.8 },
      });
      const rows = z.object({ offers: z.array(z.unknown()) }).parse(data).offers;
      const offers = rows.flatMap(raw => {
        const row = offerSchema.safeParse(raw).data;
        if (!row || gpuName(row.gpu_name) !== gpu || row.gpu_ram < (profile.vram - 1) * 1024
          || row.disk_space < disk || row.inet_down < minMbps || row.cuda_max_good < 12.8) return [];
        const specs = { vramGiB: row.gpu_ram / 1024, memoryGBs: row.gpu_mem_bw, pcieGBs: row.pcie_bw,
          ramGiB: row.cpu_ram && row.cpu_ram / 1024, powerW: row.gpu_max_power,
          cpuCores: row.cpu_cores_effective, cpuGHz: row.cpu_ghz, diskMBs: row.disk_bw };
        return [{ id: row.id, specs, reliability: row.reliability2, networkMbps: row.inet_down, hourly: row.search.totalHour,
          diskHourly: row.search.diskHour, trafficRate: row.inet_down_cost, download: row.inet_down_cost * downloadGb }];
      });
      return offersByCost(offers, billedHours);
    },
    async start(offerId, disk, restore, label) {
      if (restore) throw new Error("Vast.ai запускается с чистым диском.");
      const data = await request(`/asks/${offerId}/`, "PUT", {
        client_id: "me", image, disk, label: labelSchema.parse(label), runtype: "ssh_proxy",
        target_state: "running", cancel_unavail: true,
      });
      return z.object({ success: z.literal(true), new_contract: idSchema }).parse(data).new_contract;
    },
    get,
    async stop(id, _save, label) {
      if ((await get(id, label)).status === "stopped") return;
      const result = await request(`/instances/${id}/`, "DELETE", {}).catch(error => {
        if (error instanceof RentalProviderError && error.status === 404) return { success: true };
        throw error;
      });
      z.object({ success: z.literal(true) }).parse(result);
    },
  };
}
