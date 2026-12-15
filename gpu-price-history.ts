import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { engineSchema, type EngineProfile } from "./generation.ts";
import { defaultUsdRub, providerProfiles, providerSchema, rentalPlanSchema, type Offer, type RentalPlan, type RentalProviderId } from "./rental-provider.ts";
import { diskGb, gpuModelSchema, supportsGpu, type GpuModel } from "./teraferma.ts";

const hourMs = 3600000;
const windowDays = 56;
const timezone = "Europe/Kaliningrad";
const clock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
});
type Source = "auto" | "manual";
type Profile = { engine: EngineProfile; plan: RentalPlan; minMbps: number; downloadGb: (engine: EngineProfile) => number };
export type CatalogSample = { provider: RentalProviderId; gpu: GpuModel; offers: Offer[] | null };
type Rates = [gpu: number, disk: number, traffic: number];
type Point = { day: string; weekday: number; hour: number; gpu: number | null; session: number | null; failed: boolean };
const bandSchema = z.object({
  index: z.number(), days: z.number(), available: z.number(), checks: z.number(),
  gpuRub: z.number().nullable(), sessionRub: z.number().nullable(),
});
const seriesSchema = z.object({
  gpu: gpuModelSchema, provider: providerSchema, engine: engineSchema, downloadGb: z.number(),
  days: z.number(), available: z.number(), checks: z.number(), errors: z.number(),
  medianRub: z.number().nullable(), lowRub: z.number().nullable(), weekLowRub: z.number().nullable(),
  hours: z.array(bandSchema), weekdays: z.array(bandSchema),
  bestHour: bandSchema.nullable(), bestWeekday: bandSchema.nullable(),
});
export const priceReportSchema = z.object({
  timezone: z.string(), windowDays: z.number(), plan: rentalPlanSchema, usdRub: z.number(),
  lastAutoAt: z.number().nullable(), archivedLows: z.number(), manualSamples: z.number(),
  series: z.array(seriesSchema),
});
type Band = z.infer<typeof bandSchema>;

function median(values: number[]) {
  if (values.length === 0) return null;
  const sorted = values.sort((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
}

function summarize(points: Point[]) {
  const valid = points.filter(p => !p.failed);
  const available = valid.filter(p => p.session !== null);
  const sessions = available.map(p => p.session!);
  function band(index: number, rows: Point[], daily: boolean): Band {
    const groups = new Map<string, Point[]>();
    for (const p of rows) {
      if (p.session === null) continue;
      const list = groups.get(p.day) ?? [];
      list.push(p);
      groups.set(p.day, list);
    }
    // A partial morning cannot count as a whole weekday. Give each usable date the same weight.
    const days = [...groups.values()].filter(list => !daily || list.length >= 12);
    return {
      index, days: days.length, checks: rows.length, available: rows.filter(p => p.session !== null).length,
      gpuRub: median(days.map(day => median(day.map(p => p.gpu!))!)),
      sessionRub: median(days.map(day => median(day.map(p => p.session!))!)),
    };
  }
  const hours = Array.from({ length: 24 }, (_, i) => band(i, valid.filter(p => p.hour === i), false));
  const weekdays = Array.from({ length: 7 }, (_, i) => band(i, valid.filter(p => p.weekday === i), true));
  function best(bands: Band[], minDays: number, coverage: number) {
    const eligible = bands.filter(b => b.days >= minDays && b.available * 2 >= b.checks);
    if (eligible.length < coverage) return null;
    eligible.sort((a, b) => a.sessionRub! - b.sessionRub! || b.days - a.days);
    return eligible[0].sessionRub! + 0.005 < eligible.at(-1)!.sessionRub! ? eligible[0] : null;
  }
  return {
    days: new Set(available.map(p => p.day)).size, available: available.length, checks: valid.length,
    errors: points.length - valid.length, medianRub: median(sessions), lowRub: sessions.length ? Math.min(...sessions) : null,
    hours, weekdays, bestHour: best(hours, 7, 18), bestWeekday: best(weekdays, 3, 7),
  };
}

// Prices are in the provider's currency. No account data, server addresses or machine IDs.
const migrations = [
  `CREATE TABLE gpu_catalog_hours (
    hour_utc INTEGER NOT NULL, provider TEXT NOT NULL, gpu TEXT NOT NULL, source TEXT NOT NULL,
    disk_gb INTEGER NOT NULL, min_mbps INTEGER NOT NULL, checked_ms INTEGER NOT NULL,
    usd_rub REAL NOT NULL, offer_count INTEGER, min_gpu REAL, min_session REAL,
    billed_minutes INTEGER NOT NULL, download_gb REAL NOT NULL, engine TEXT NOT NULL, rates_json TEXT,
    PRIMARY KEY (hour_utc, provider, gpu, source, disk_gb, min_mbps)
  ) WITHOUT ROWID`,
  `CREATE TABLE gpu_session_lows (
    profile TEXT NOT NULL, hour_utc INTEGER NOT NULL, price REAL NOT NULL, legacy INTEGER NOT NULL,
    PRIMARY KEY (profile, hour_utc, legacy)
  ) WITHOUT ROWID`,
];

export async function openPriceHistory(storage: BbPluginApi["storage"]) {
  const db = storage.database();
  storage.migrate(db, migrations);
  function transaction<T>(work: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const legacy = z.array(z.object({ key: z.string().max(128), hour: z.number().int(), price: z.number().nonnegative() }))
    .max(1200).safeParse(await storage.kv.get("public-gpu-prices-v1")).data ?? [];
  const archive = db.prepare("INSERT OR IGNORE INTO gpu_session_lows VALUES (?, ?, ?, 1)");
  transaction(() => { for (const row of legacy) archive.run(row.key, row.hour, row.price); });
  const previous = db.prepare("SELECT min(price) AS price FROM gpu_session_lows WHERE profile = ? AND hour_utc > ? AND hour_utc <= ?");
  const saveLow = db.prepare(`INSERT INTO gpu_session_lows VALUES (?, ?, ?, 0)
    ON CONFLICT DO UPDATE SET price = min(price, excluded.price)`);
  const store = db.prepare(`INSERT INTO gpu_catalog_hours VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET checked_ms = excluded.checked_ms, usd_rub = excluded.usd_rub,
      offer_count = excluded.offer_count, min_gpu = excluded.min_gpu, min_session = excluded.min_session,
      billed_minutes = excluded.billed_minutes, download_gb = excluded.download_gb,
      engine = excluded.engine, rates_json = excluded.rates_json
    WHERE gpu_catalog_hours.offer_count IS NULL OR
      (excluded.source = 'manual' AND excluded.offer_count IS NOT NULL)`);
  function save(samples: CatalogSample[], profile: {
    checkedAt: number; source: Source; engine: EngineProfile; plan: RentalPlan; minMbps: number; downloadGb: number;
  }) {
    const { checkedAt, source, engine, plan, minMbps, downloadGb } = profile;
    const hour = Math.floor(checkedAt / hourMs);
    const minutes = plan.setupMinutes + plan.workMinutes;
    return transaction(() => samples.map(({ provider, gpu, offers }) => {
      const rates: Rates[] | null = offers?.map(o => [o.hourly - o.diskHourly, o.diskHourly, o.trafficRate]) ?? null;
      const first = offers?.[0]; // Sorted by the scanner for this plan.
      const session = first ? first.hourly * (minutes / 60) + first.download : null;
      const minGpu = rates?.length ? Math.min(...rates.map(r => r[0])) : null;
      store.run(hour, provider, gpu, source, diskGb, minMbps, checkedAt, plan.usdRub ?? defaultUsdRub,
        offers?.length ?? null, minGpu, session, minutes, downloadGb, engine, rates && JSON.stringify(rates));
      const key = [engine, provider, gpu, minutes / 60, diskGb, minMbps, downloadGb].join("/");
      const { price } = previous.get(key, hour - 168, hour) as { price: number | null };
      if (session !== null) saveLow.run(key, hour, session);
      return { provider, gpu, price };
    }));
  }

  const query = db.prepare(`SELECT hour_utc, checked_ms, provider, gpu, min_gpu, rates_json FROM gpu_catalog_hours
    WHERE hour_utc BETWEEN ? AND ? AND source = 'auto' AND disk_gb = ? AND min_mbps = ?`);
  function report({ engine, plan, minMbps, downloadGb }: Profile): z.infer<typeof priceReportSchema> {
    const end = Math.floor(Date.now() / hourMs);
    const start = end - windowDays * 24 + 1;
    const usdRub = plan.usdRub ?? defaultUsdRub;
    const hours = (plan.workMinutes + plan.setupMinutes) / 60;
    const rows = query.all(start, end, diskGb, minMbps) as {
      hour_utc: number; checked_ms: number; provider: RentalProviderId; gpu: GpuModel;
      min_gpu: number | null; rates_json: string | null;
    }[];
    const local = new Map<number, Pick<Point, "day" | "hour" | "weekday">>();
    for (const row of rows) {
      if (local.has(row.hour_utc)) continue;
      const parts = Object.fromEntries(clock.formatToParts(row.hour_utc * hourMs).map(p => [p.type, p.value]));
      const day = [parts.year, parts.month, parts.day].join("-");
      const weekday = (new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7;
      local.set(row.hour_utc, { day, hour: Number(parts.hour), weekday });
    }
    const series = gpuModelSchema.options.flatMap(gpu => providerSchema.options.map(provider => {
      const target = supportsGpu(engine, gpu) ? engine : "strata";
      const gb = downloadGb(target);
      const fx = providerProfiles[provider].currency === "RUB" ? 1 : usdRub;
      const points = rows.filter(r => r.provider === provider && r.gpu === gpu).map(r => {
        const rates: Rates[] = r.rates_json ? JSON.parse(r.rates_json) : [];
        const session = rates.length ? Math.min(...rates.map(([base, disk, traffic]) =>
          ((base + disk) * hours + traffic * gb) * fx)) : null;
        return { ...local.get(r.hour_utc)!, gpu: r.min_gpu === null ? null : r.min_gpu * fx,
          session, failed: r.rates_json === null };
      });
      const key = [target, provider, gpu, hours, diskGb, minMbps, gb].join("/");
      const { price } = previous.get(key, end - 168, end) as { price: number | null };
      return { gpu, provider, engine: target, downloadGb: gb, weekLowRub: price === null ? null : price * fx,
        ...summarize(points) };
    }));
    const archiveCount = db.prepare("SELECT count(*) AS n FROM gpu_session_lows WHERE legacy=1").get() as { n: number };
    const manual = db.prepare("SELECT count(*) AS n FROM gpu_catalog_hours WHERE source='manual' AND hour_utc BETWEEN ? AND ?")
      .get(start, end) as { n: number };
    return { timezone, windowDays, plan, usdRub, lastAutoAt: rows.length ? Math.max(...rows.map(r => r.checked_ms)) : null,
      archivedLows: archiveCount.n, manualSamples: manual.n, series };
  }
  return { save, report };
}
