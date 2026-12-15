import type { CatalogSample, openPriceHistory } from "./gpu-price-history.ts";
import { z } from "zod";
import { engineSchema, type EngineProfile } from "./generation.ts";
import { defaultUsdRub, providerProfiles, providerSchema, rentalPlanSchema, type Offer, type RentalPlan, type RentalProviderId } from "./rental-provider.ts";
import { diskGb, gpuModelSchema, supportsGpu, type GpuModel } from "./teraferma.ts";

export function estimateSprint(billedHours: number, sessionsPerWeek: number, hourly: number, download: number) {
  const session = billedHours * hourly + download;
  return { session, month: session * sessionsPerWeek * 52 / 12 };
}

const cost = z.number().nonnegative();
const dealSchema = z.object({
  provider: providerSchema, gpu: gpuModelSchema, offerId: z.number().int().positive(),
  count: z.number().int().positive(), networkMbps: cost, reliability: z.number(),
  hourlyRub: cost, diskHourlyRub: cost, downloadRub: cost, sessionRub: cost, workHourRub: cost, monthRub: cost,
  medianRub: cost.nullable(), belowMedianPct: cost.nullable(), previousLowRub: cost.nullable(),
  breakEven: z.object({ gpu: gpuModelSchema, workMinutes: cost }).nullable(),
});
export const dealsSchema = z.object({
  checkedAt: z.number(), engine: engineSchema, plan: rentalPlanSchema, usdRub: z.number().positive(),
  diskGb: cost, downloadGb: cost, minMbps: cost, deals: z.array(dealSchema),
  unavailable: z.array(z.object({ provider: providerSchema, gpu: gpuModelSchema, problem: z.string() })),
  historySaved: z.boolean(),
});
type Deal = z.infer<typeof dealSchema>;
type Result = z.infer<typeof dealsSchema>;
type Params = {
  plan: RentalPlan; engine: EngineProfile; minMbps: number; downloadGb: number;
  only?: GpuModel[]; source?: "auto" | "manual";
  onCatalog?: (provider: RentalProviderId, gpu: GpuModel, sorted: Offer[], fx: number) => void;
};
type Catalog = (provider: RentalProviderId, gpu: GpuModel, disk: number, minMbps: number, gb: number, hours: number) => Promise<Offer[]>;
export function dealScanner(catalog: Catalog, history: Awaited<ReturnType<typeof openPriceHistory>>) {
  return async ({ plan, engine, minMbps, downloadGb, only, onCatalog, source = "manual" }: Params): Promise<Result> => {
    const samples: CatalogSample[] = [];
    const usdRub = plan.usdRub ?? defaultUsdRub;
    const hours = (plan.workMinutes + plan.setupMinutes) / 60;
    const gpus = (only ?? gpuModelSchema.options).filter(gpu => supportsGpu(engine, gpu));
    const unavailable: Result["unavailable"] = [];
    const deals: Deal[] = [];
    const rate = (provider: RentalProviderId) => providerProfiles[provider].currency === "RUB" ? 1 : usdRub;
    await Promise.all(gpus.flatMap(gpu => providerSchema.options.map(async provider => {
      try {
        const offers = await catalog(provider, gpu, diskGb, minMbps, downloadGb, hours);
        const fx = rate(provider);
        const total = (offer: Offer) => (offer.hourly * hours + offer.download) * fx;
        const sorted = [...offers].sort((a, b) => total(a) - total(b));
        onCatalog?.(provider, gpu, sorted, fx);
        samples.push({ provider, gpu, offers: sorted });
        if (!sorted.length) {
          unavailable.push({ provider, gpu, problem: "Нет подходящих предложений" });
          return;
        }
        const first = sorted[0];
        const n = sorted.length;
        const medianRub = n < 3 ? null : (total(sorted[Math.floor((n - 1) / 2)]) + total(sorted[Math.floor(n / 2)])) / 2;
        const { session, month } = estimateSprint(hours, plan.sessionsPerWeek, first.hourly, first.download);
        deals.push({
          provider, gpu, offerId: first.id, count: n, networkMbps: first.networkMbps, reliability: first.reliability,
          hourlyRub: first.hourly * fx, diskHourlyRub: first.diskHourly * fx, downloadRub: first.download * fx,
          sessionRub: session * fx, workHourRub: session * fx * 60 / plan.workMinutes, monthRub: month * fx,
          medianRub, belowMedianPct: medianRub ? Math.max(0, 100 * (1 - total(first) / medianRub)) : null,
          previousLowRub: null, breakEven: null,
        });
      } catch {
        samples.push({ provider, gpu, offers: null });
        unavailable.push({ provider, gpu, problem: "Каталог временно недоступен" });
      }
    })));
    deals.sort((a, b) => a.sessionRub - b.sessionRub || b.reliability - a.reliability || b.networkMbps - a.networkMbps);
    // Compare the same job within a provider, keeping setup and downloads fixed.
    for (const deal of deals) {
      const cheapest = deals.find(row => row.provider === deal.provider);
      if (!cheapest || cheapest.sessionRub >= deal.sessionRub) continue;
      const minutes = (cheapest.sessionRub - deal.downloadRub) * 60 / deal.hourlyRub - plan.setupMinutes;
      deal.breakEven = { gpu: cheapest.gpu, workMinutes: Math.max(0, minutes) };
    }
    unavailable.sort((a, b) => a.gpu.localeCompare(b.gpu) || a.provider.localeCompare(b.provider));
    const checkedAt = Date.now();
    let historySaved = true;
    try {
      const lows = history.save(samples, { checkedAt, source, engine, plan, minMbps, downloadGb });
      for (const deal of deals) {
        const previous = lows.find(r => r.provider === deal.provider && r.gpu === deal.gpu);
        if (previous?.price != null) deal.previousLowRub = previous.price * rate(deal.provider);
      }
    } catch { historySaved = false; }
    return { checkedAt, engine, plan, usdRub, diskGb, minMbps, downloadGb, deals, unavailable, historySaved };
  };
}
