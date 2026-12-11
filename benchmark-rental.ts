import { z } from "zod";
import { randomUUID } from "node:crypto";
import { RentalProviderError, type Instance, type RentalProvider } from "./rental-provider.ts";
import { defaultGpu, diskGb, draftBytes, weightsBytes } from "./teraferma.ts";

export const benchmarkPlanSchema = z.object({ minutes: z.number().int().positive(), maxUsd: z.number().positive(),
  dflash: z.boolean().optional(), minMbps: z.number().int().positive().optional() });
const id = z.number().int().positive();
const leaseSchema = benchmarkPlanSchema.extend({
  id: id.optional(), label: z.string().regex(/^rentgpu-fast-[a-f0-9-]{36}$/), requestedAt: z.number(), stopAt: z.number(),
  downloadUsd: z.number().nonnegative(), stopping: z.boolean().optional(), attemptedStopAt: z.number().optional(),
});
const receiptSchema = z.object({ id, from: z.number(), to: z.number(),
  totalAmount: z.number().nullable(), rentalAmount: z.number().nullable(), trafficAmount: z.number().nullable() });
const stateSchema = z.object({ lease: leaseSchema.nullable(), receipt: receiptSchema.nullable() });
type State = z.infer<typeof stateSchema>;
type Lease = z.infer<typeof leaseSchema>;
type Plan = z.infer<typeof benchmarkPlanSchema>;

export const isolatedBenchmarkStatusSchema = z.object({ phase: z.enum(["off", "starting", "running", "stopping"]),
  id: id.nullable(), label: z.string().nullable(), stopAt: z.number().nullable(), hourlyUsd: z.number().nullable(), message: z.string().nullable(),
  ssh: z.object({ host: z.string(), port: id, user: z.literal("root") }).nullable(), receipt: receiptSchema.nullable(),
});

export function isolatedBenchmark(initial: unknown, persist: (state: State) => Promise<unknown>, clientFor: () => RentalProvider) {
  const loaded = stateSchema.safeParse(initial ?? { lease: null, receipt: null });
  let state: State = loaded.data ?? { lease: null, receipt: null };
  let instance: Instance | null = null;
  let message: string | null = loaded.success ? null : "Не удалось прочитать состояние отдельного стенда Vast.ai.";
  let queue: Promise<unknown> = Promise.resolve();
  let checking = false;
  async function store(lease: Lease | null, receipt = state.receipt) {
    const next = { lease, receipt };
    await persist(next);
    state = next;
  }
  function status(): z.infer<typeof isolatedBenchmarkStatusSchema> {
    const { lease, receipt } = state;
    const ssh = lease?.id && !lease.stopping && Date.now() < lease.stopAt && instance?.id === lease.id
      && !instance.error && instance.status === "running" && instance.gpu === defaultGpu && instance.gpu_count === 1
      ? instance.access?.ssh ?? null : null;
    return { phase: !lease ? "off" : lease.stopping ? "stopping" : ssh ? "running" : "starting",
      id: lease?.id ?? null, label: lease?.label ?? null, stopAt: lease?.stopAt ?? null,
      hourlyUsd: lease && instance?.id === lease.id ? instance?.hourly ?? null : null,
      ssh, receipt, message };
  }
  function transact(job: () => Promise<void>) {
    const result = queue.then(job).catch(error => { message = error instanceof Error ? error.message : "Сбой API Vast.ai."; }).then(status);
    queue = result;
    return result;
  }
  async function reconcile() {
    let lease = state.lease;
    if (!lease) return;
    if (!lease.stopping && Date.now() >= lease.stopAt) {
      lease = { ...lease, stopping: true };
      await store(lease);
    }
    const client = clientFor();
    if (lease.id == null) {
      const matches = await client.list(lease.label);
      if (matches.length === 0 && Date.now() - lease.requestedAt > 180_000) {
        await store(null);
        message = "Vast.ai не подтвердил создание стенда.";
      } else if (matches.length === 1) await store({ ...lease, id: matches[0].id });
      return;
    }
    const current = await client.get(lease.id, lease.label);
    instance = current;
    if (current.status === "stopped" && !current.billing) {
      await store(null, { id: current.id, from: lease.requestedAt, to: Date.now(),
        totalAmount: null, rentalAmount: null, trafficAmount: null });
      instance = null;
      return;
    }
    const wrongGpu = current.status === "running" && (current.gpu !== defaultGpu || current.gpu_count !== 1);
    const overBudget = current.hourly != null && current.hourly * lease.minutes / 60 + lease.downloadUsd > lease.maxUsd;
    if (!lease.stopping && (current.error || wrongGpu || overBudget)) {
      message = current.error ?? (wrongGpu ? "Vast.ai выдал другую конфигурацию GPU." : "Тариф стенда превышает бюджет.");
      lease = { ...lease, stopping: true };
      await store(lease);
    }
    if (lease.stopping && Date.now() - (lease.attemptedStopAt ?? 0) >= 15_000) {
      await store({ ...lease, attemptedStopAt: Date.now() });
      await client.stop(current.id, false, lease.label);
    } else if (!lease.stopping && current.status === "running") message = null;
  }
  return {
    status,
    hasLease: () => !loaded.success || state.lease !== null,
    start: (plan: Plan) => transact(async () => {
      if (!loaded.success) throw new Error("Проверьте состояние отдельного стенда Vast.ai в кабинете.");
      if (state.lease) throw new Error("На Vast.ai уже есть отдельный стенд.");
      instance = null;
      message = null;
      const client = clientFor();
      const hours = plan.minutes / 60;
      const downloadGb = (weightsBytes + (plan.dflash === false ? 0 : draftBytes)) / 1e9;
      const [existing, account, sshKey, offers] = await Promise.all([
        client.list(), client.account(), client.verifySshKey?.(), client.compatibleOffers(defaultGpu, diskGb, plan.minMbps ?? 1000, downloadGb, hours),
      ]);
      if (existing.length) throw new Error("На Vast.ai уже есть аренда RentGPU Fast.");
      if (!account.verified || !sshKey) throw new Error("Проверьте доступ и открытый ключ SSH в Vast.ai.");
      const affordable = offers.filter(offer => Math.max(1, hours) * offer.hourly + offer.download <= account.balance
        && hours * offer.hourly + offer.download <= plan.maxUsd);
      if (!affordable.length) throw new Error("В пределах бюджета замера сейчас нет подходящей RTX 4090.");
      for (const offer of affordable.slice(0, 5)) {
        const requestedAt = Date.now();
        const lease = { ...plan, requestedAt, stopAt: requestedAt + plan.minutes * 60_000,
          label: `rentgpu-fast-${randomUUID()}`, downloadUsd: offer.download };
        await store(lease);
        try {
          const instanceId = await client.start(offer.id, diskGb, false, lease.label);
          await store({ ...lease, id: instanceId });
          return;
        } catch (error) {
          if (error instanceof RentalProviderError && error.offerUnavailable) continue;
          if (error instanceof RentalProviderError && error.status < 500 && ![408, 409, 429].includes(error.status)) await store(null);
          throw error;
        }
      }
      await store(null);
      throw new Error("Предложения Vast.ai стали недоступны. Можно повторить поиск.");
    }),
    stop: () => transact(async () => {
      if (!state.lease) return;
      await store({ ...state.lease, stopping: true });
      await reconcile();
    }),
    poll() {
      if (!state.lease || checking) return;
      checking = true;
      void transact(reconcile).finally(() => { checking = false; });
    },
    refreshReceipt: () => transact(async () => {
      const receipt = state.receipt;
      if (!receipt) return;
      const charges = await clientFor().charges?.(receipt.id, receipt.from, receipt.to);
      if (charges) await store(state.lease, { ...receipt, ...charges });
    }),
  };
}
