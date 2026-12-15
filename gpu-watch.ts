import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { engineSchema, type EngineProfile } from "./generation.ts";
import { type dealScanner } from "./gpu-deals.ts";
import { defaultUsdRub, providerSchema, type RentalPlan } from "./rental-provider.ts";
import { gpuModelSchema, supportsGpu } from "./teraferma.ts";

const key = "gpu-price-alerts-v1";
const hour = 3600_000;
const limits = { "rtx-3090": 30, "rtx-4090": 45, "rtx-5090": 70 };
const channel = z.enum(["web", "desktop", "mobile"]);
const deliverySchema = z.object({ ok: z.literal(true), channels: z.array(channel) });
const pair = z.object({ provider: providerSchema, gpu: gpuModelSchema });
const match = pair.extend({
  engine: engineSchema, offerId: z.number(), gpuRub: z.number(), hourlyRub: z.number(),
  sessionRub: z.number(), reliability: z.number(), downloadGb: z.number(), trafficRubPerGb: z.number(),
});
const snapshot = z.object({
  checkedAt: z.number(), workMinutes: z.number(), setupMinutes: z.number(), usdRub: z.number(),
  matches: z.array(match).max(6), failed: z.array(pair).max(6), historySaved: z.boolean().optional(),
});
const record = z.object({
  enabled: z.boolean(), latest: snapshot.nullable(), lastSentAt: z.number().nullable(),
  channels: z.array(channel), deliveryFailed: z.boolean(),
  sent: z.array(pair.extend({ at: z.number(), hourlyRub: z.number(), trafficRubPerGb: z.number(), misses: z.number() })).max(6),
});
export const watchSchema = record.omit({ sent: true }).extend({ limits: z.record(gpuModelSchema, z.number()) });
type State = z.infer<typeof record>;
type Pair = z.infer<typeof pair>;
type Match = z.infer<typeof match>;
type Profile = { engine: EngineProfile; plan: RentalPlan; minMbps: number; downloadGb: (engine: EngineProfile) => number };
const same = (a: Pair, b: Pair) => a.provider === b.provider && a.gpu === b.gpu;
const pairs = providerSchema.options.flatMap(provider => gpuModelSchema.options.map(gpu => ({ provider, gpu })));
const money = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });

function notification(rows: Match[], selected: EngineProfile) {
  const title = "RentGPU · карта за час → весь сеанс, ₽";
  const lines = rows.map(row => {
    const source = row.provider === "vast" ? "Vast" : "Тераферма";
    return `${source} ${row.gpu.slice(4)}  ${money.format(row.gpuRub)} → ${money.format(row.sessionRub)}`;
  });
  const fallback = [...new Set(rows.filter(row => row.engine !== selected).map(row => row.gpu.slice(4)))];
  if (fallback.length) lines.push(`${fallback.join(", ")} · Strata`);
  const body = lines.join("\n");
  return { title, body: body.length <= 180 ? body : body.replaceAll("Тераферма", "ТФ") };
}

// The watch observes public catalogs only. It has no reference to a rental action or credentials.
export async function createGpuWatch(bb: Pick<BbPluginApi, "storage" | "background" | "sdk">,
  scan: ReturnType<typeof dealScanner>, profile: () => Profile, signal: AbortSignal) {
  let state: State = record.safeParse(await bb.storage.kv.get(key)).data ?? {
    enabled: false, latest: null, lastSentAt: null, channels: [], deliveryFailed: false, sent: [],
  };
  const status = () => {
    const { sent, ...view } = state;
    return { ...view, limits };
  };
  async function save(next: State) {
    await bb.storage.kv.set(key, next);
    state = next;
  }
  let wanted = state.enabled;
  async function check(source: "auto" | "manual" = "auto") {
    if (!wanted || !state.enabled || signal.aborted) return;
    const { engine, plan, minMbps, downloadGb } = profile();
    const hours = (plan.workMinutes + plan.setupMinutes) / 60;
    const matches: Match[] = [];
    let historySaved = true;
    const checked: Pair[] = [];
    // An unsupported card is quoted separately for Strata. Never change the user's engine.
    const extra = gpuModelSchema.options.filter(gpu => !supportsGpu(engine, gpu));
    async function collect(model: EngineProfile, only?: typeof extra) {
      const gb = downloadGb(model);
      const result = await scan({ plan, engine: model, minMbps, downloadGb: gb, only, source,
        onCatalog(provider, gpu, sorted, fx) {
          checked.push({ provider, gpu });
          // A cheaper overall session can have a higher GPU rate. Inspect every eligible offer.
          const gpuPrice = (offer: typeof sorted[number]) => (offer.hourly - offer.diskHourly) * fx;
          const offer = sorted.find(row => gpuPrice(row) > 0 && gpuPrice(row) <= limits[gpu] + 1e-8);
          if (!offer) return;
          matches.push({ provider, gpu, engine: model, offerId: offer.id, gpuRub: gpuPrice(offer),
            downloadGb: gb, trafficRubPerGb: offer.trafficRate * fx,
            hourlyRub: offer.hourly * fx, sessionRub: (offer.hourly * hours + offer.download) * fx, reliability: offer.reliability });
        },
      });
      if (!result.historySaved) historySaved = false;
    }
    await Promise.all([collect(engine), ...(extra.length ? [collect("strata", extra)] : [])]);
    if (signal.aborted || !wanted) return;
    const now = Date.now();
    const failed = pairs.filter(p => !checked.some(c => same(p, c)));
    matches.sort((a, b) => a.sessionRub - b.sessionRub || a.gpu.localeCompare(b.gpu) || a.provider.localeCompare(b.provider));
    const latest = { checkedAt: now, matches, failed, historySaved, workMinutes: plan.workMinutes, setupMinutes: plan.setupMinutes,
      usdRub: plan.usdRub ?? defaultUsdRub };
    const sent = state.sent.map(row => {
      if (failed.some(p => same(p, row))) return row;
      const present = matches.some(p => same(p, row));
      return { ...row, misses: present ? (row.misses >= 3 ? 3 : 0) : Math.min(row.misses + 1, 3) };
    });
    const fresh = matches.filter(row => {
      const prev = sent.find(p => same(row, p));
      if (!prev) return true;
      // Reprice the previous rates for today's plan. Shortening a session isn't a discount.
      const previousCost = prev.hourlyRub * hours + prev.trafficRubPerGb * row.downloadGb;
      return (now - prev.at >= 6 * hour && prev.misses >= 3) ||
        (now - prev.at >= hour && row.sessionRub <= previousCost * 0.9);
    });
    const next = { ...state, latest, sent, deliveryFailed: false };
    if (fresh.length) {
      const delivered = await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications", method: "notifications.send",
        input: notification(fresh, engine), outputSchema: deliverySchema,
      }).catch(() => null);
      if (delivered?.channels.length) {
        next.channels = delivered.channels;
        next.lastSentAt = now;
        next.sent = sent.filter(row => !fresh.some(p => same(row, p)));
        for (const { provider, gpu, hourlyRub, trafficRubPerGb } of fresh) {
          next.sent.push({ provider, gpu, hourlyRub, trafficRubPerGb, at: now, misses: 0 });
        }
      } else next.deliveryFailed = true; // Retry only while the offer still qualifies.
    }
    await save(next);
  }
  // Serialize scheduled runs and toggles separately from all billing and stop operations.
  let pending = Promise.resolve();
  function enqueue(action: () => Promise<void>) {
    const run = pending.then(action);
    pending = run.catch(() => {});
    return run;
  }
  bb.background.schedule("gpu-price-alerts", "0 * * * *", () => enqueue(check));
  return {
    status,
    setEnabled(enabled: boolean) {
      wanted = enabled;
      return enqueue(async () => {
        if (state.enabled === enabled) return;
        try { await save({ ...state, enabled }); }
        catch (error) {
          if (wanted === enabled) wanted = state.enabled;
          throw error;
        }
        if (enabled) await check("manual");
      });
    },
  };
}
