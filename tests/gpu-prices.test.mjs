import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openPriceHistory, priceReportSchema } from "../gpu-price-history.ts";

const hour = 3600000;
const start = Date.parse("2026-11-01T22:00:00Z"); // Monday at midnight in Kaliningrad
const profile = { engine: "seppia-dflash2", minMbps: 1000, downloadGb: () => 10,
  plan: { workMinutes: 60, setupMinutes: 0, sessionsPerWeek: 2, usdRub: 100 } };
const rate = (base, disk = 0, traffic = 0) => ({
  id: 1, hourly: base + disk, diskHourly: disk, download: traffic * 10, trafficRate: traffic,
  networkMbps: 2000, reliability: 0.99,
});
const pair = { provider: "teraferma", gpu: "rtx-3090" };

async function fixture(t, legacy = []) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let applied = false;
  const storage = {
    database: () => db,
    migrate(handle, sql) {
      if (!applied) sql.forEach(statement => handle.exec(statement));
      applied = true;
    },
    kv: { async get() { return legacy; } },
  };
  const book = await openPriceHistory(storage);
  let now = start;
  t.mock.method(Date, "now", () => now);
  function put(h, offers, source = "auto", provider = pair.provider) {
    now = start + h * hour;
    return book.save([{ ...pair, offers, provider }], { ...profile, downloadGb: 10, checkedAt: now, source });
  }
  return { db, book, put, storage };
}

test("SQLite keeps old minima separate and distinguishes unavailable, empty, manual and scheduled hours", async t => {
  const legacy = [{ key: "seppia-dflash2/teraferma/rtx-3090/1/80/1000/10", hour: start/hour, price: 18 }];
  const { book, put, storage, db } = await fixture(t, legacy);
  assert.equal(put(0, [rate(30)])[0].price, 18);
  put(0, [rate(99)]); // Same hour must not be overweighted.
  put(0, [rate(2)], "manual");
  put(1, []);
  put(2, null);
  const reopened = await openPriceHistory(storage);
  const report = priceReportSchema.parse(reopened.report(profile));
  const row = report.series[0];
  assert.equal(report.archivedLows, 1);
  assert.equal(report.manualSamples, 1);
  assert.equal(row.weekLowRub, 2);
  assert.equal(row.available, 1);
  assert.equal(row.checks, 2);
  assert.equal(row.errors, 1);
  assert.equal(row.hours[0].sessionRub, 30);
  assert.equal(row.hours[1].sessionRub, null);
  assert.equal(row.medianRub, 30);
  assert.equal(row.bestHour, null);
  assert.equal(row.bestWeekday, null);
  assert.equal(db.prepare("SELECT count(*) n FROM gpu_catalog_hours").get().n, 4);
  assert.equal(book.report(profile).series[4].engine, "strata");
});

test("stored rate components can be repriced for a new plan, download size and FX", async t => {
  const { book, put } = await fixture(t);
  put(0, [rate(0.35, 0.05, 0), rate(0.15, 0.05, 0.03)], "auto", "vast");
  const report = book.report(profile).series[1];
  assert.ok(Math.abs(report.hours[0].gpuRub - 15) < 1e-8);
  assert.ok(Math.abs(report.medianRub - 40) < 1e-8);
  const longer = book.report({ ...profile, plan: { ...profile.plan, usdRub: 80, workMinutes: 175, setupMinutes: 5 } });
  assert.ok(Math.abs(longer.series[1].medianRub - 72) < 1e-8);
  assert.equal(book.report({ ...profile, downloadGb: () => 0 }).series[1].medianRub, 20);
  assert.equal(book.report({ ...profile, minMbps: 1500 }).series[1].medianRub, null);
  put(56 * 24, [rate(1)], "auto", "vast");
  assert.equal(book.report(profile).series[1].medianRub, 100);
});

test("hourly and weekday recommendations need repeated coverage and ignore one-off discounts", async t => {
  const { book, put } = await fixture(t);
  for (let d = 0; d < 21; d++) {
    for (let h = 0; h < 24; h++) {
      const price = 50 - (h === 3 ? 15 : 0) - (d % 7 === 5 ? 7 : 0);
      put(d * 24 + h, [rate(d === 0 && h === 6 ? 1 : price)]);
    }
    if (d === 5) assert.equal(book.report(profile).series[0].bestHour, null);
    if (d === 10) assert.equal(book.report(profile).series[0].bestWeekday, null);
  }
  const row = book.report(profile).series[0];
  assert.equal(row.bestHour.index, 3);
  assert.equal(row.bestHour.sessionRub, 35);
  assert.equal(row.bestWeekday.index, 5);
  assert.equal(row.bestWeekday.sessionRub, 43);
  assert.equal(row.days, 21);
  assert.equal(row.lowRub, 1);
  assert.equal(row.medianRub, 50);
});
