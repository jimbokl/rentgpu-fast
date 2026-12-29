import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { rentalPlanSchema, selectHosts } from "../rental-provider.ts";
import { DatabaseSync } from "node:sqlite";

let state;
const execFile = () => { throw new Error("Use the mock promises implementation"); };
execFile[Symbol.for("nodejs.util.promisify.custom")] = async (command, args) => {
  state.commands.push([command, ...args]);
  const remote = args.at(-1);
  const stats = "190, 12345, 24564, 87, 54\n" + (remote.includes("--available-mib") ? "available_mib=1472\n" : "");
  return { stdout: remote.includes("setup.failed") ? state.setupStage : remote.startsWith("nvidia-smi") ? stats : "", stderr: "" };
};
mock.module("node:child_process", { namedExports: { execFile, spawn: () => ({ on() {}, unref() {}, kill() {} }) } });
const sshKey = "ssh-ed25519 AAAARentgpuFastFixture key";
mock.module("node:fs/promises", { namedExports: { access: async () => {}, readFile: async () => sshKey } });
mock.module("node:timers/promises", { namedExports: { setTimeout: (_ms, _value, { signal }) => new Promise(resolve => {
  state.wake = resolve;
  signal.addEventListener("abort", resolve, { once: true });
}) } });
mock.module(new URL("../model-proxy.ts", import.meta.url), {
  namedExports: { modelPort: 18098, tunnelPort: 18198, modelProxy: () => ({
    llamaMetrics: () => null, listen: async () => {}, close() {}, allow(value) { state.accepting = value; }, setUnavailable() {},
    setAgentLimit(value) { state.agentLimit = value; },
    sampleMemory(value) { state.availableMiB = value; },
    setGeneration(value) { state.generation = value; }, setInference(value) { state.inference = value; }, inference() { return state.inference; },
    arm() { state.lastActivity ??= Date.now(); }, reset() { state.lastActivity = null; },
    activity() { return { active: state.active, queued: 0, streaming: 0, paused: 0, oldestRequestAt: null, lastActivity: state.lastActivity }; },
  }) },
});

const { default: plugin } = await import("../server.ts");
const context = 65536;
const options = { context, maxOutput: 2048, temperature: 0.3, dflash: false };
const empty = { requests: 0, failed: 0, reported: 0, inputTokens: 0, outputTokens: 0, lastUsage: null };
const offer = { id: 71, gpu: "rtx-4090", num_gpus: 1, vram: 24, verified: true, reliability: 0.99,
  disk: 90, cuda: "12.8", price: 37, disk_rub: 0.5, net_down: 1500, traffic_rub: 0.5 };

async function fixture(t, apiToken = "tf_live_mock_abcdefghijkl") {
  state = { now: Date.now(), commands: [], active: 0, lastActivity: null, accepting: false, healthContext: 204800, inference: empty,
    providerStatus: "running", providerBilling: true, releases: [], startCount: 0, created: false, rejectStop: false,
    offers: [{ ...offer }], balance: 100, accountStatus: 200, balanceGate: null, requests: [], catalogGpu: [], vastCatalogError: false,
    gpuModel: "rtx-4090", offerId: 71, setupStage: "ready", drafter: "none",
    vastLabel: null, vastLostStart: false, vastRemoved: false, vastForeignLabel: false, vastDeletes: 0, vastCharges: "pending",
    vastOffers: [96], vastOfferErrors: new Map(), vastMinMbps: 1000 };
  t.mock.method(Date, "now", () => state.now);
  const memory = new Map();
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let release;
  let service;
  let actions;
  let cli;
  const schedules = new Map();
  const notifications = [];
  const providers = [];
  const instance = () => ({ id: 33, status: state.providerStatus, billing: state.providerBilling,
    gpu: state.gpuModel, gpu_count: 1, template: "pytorch", workspace_ready: true,
    specs: { net_down_mbps: state.actualMbps ?? 1470 }, access: { ssh: { host: "teraferma.io", user: "root", port: 2222 } },
    cost_rub: state.freeStop ? 0 : state.rentalCost ?? 5, traffic_rub: state.freeStop ? 0 : 2,
  });

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.host === "127.0.0.1:18198") {
      if (state.rosetta) {
        if (url.pathname === "/health") return Response.json({ status: "ok" });
        if (url.pathname === "/props") return Response.json({ default_generation_settings: { n_ctx: state.healthContext } });
        if (url.pathname === "/v1/models") return Response.json({ data: [{ id: state.rosetta }] });
      }
      if (url.pathname === "/health") return Response.json({ loaded: true, max_context: state.healthContext, model: "qwen4-35b-a3b-abliterated-q3-strata-1m" });
      if (url.pathname === "/v1/stats") return Response.json({ drafter: { kind: state.drafter } });
      assert.equal(url.pathname, "/metrics");
      return Response.json({ requests: [{ decode_ms: 500, engine_generated: 101, first_engine_token_s: 0.13,
        prompt_total: 196000, prompt_read: 1000, reused: 100000, prompt_ms: 120, finish: "stop" }] });
    }
    if (url.host === "console.vast.ai") {
      state.requests.push([init?.method ?? "GET", url.pathname]);
      assert.equal(init?.headers.Authorization, url.pathname === "/api/v0/bundles/" ? undefined : "Bearer vast-mock-key-1234567");
      const current = { id: 33, label: state.vastForeignLabel ? "different-label" : state.vastLabel,
        actual_status: "running", gpu_name: state.vastGpu ?? "RTX 4090", num_gpus: 1, start_date: state.now / 1000,
        ssh_host: "ssh5.vast.ai", ssh_port: 33001, inet_down: 1500, dph_total: 0.45 };
      switch (url.pathname) {
        case "/api/v0/users/current/": return Response.json({ balance: 0, credit: 8.25 });
        case "/api/v0/ssh/": return Response.json([{ public_key: sshKey }]);
        case "/api/v0/charges/": {
          assert.equal(init.method, "GET");
          assert.equal(url.searchParams.get("format"), "table");
          const filters = JSON.parse(url.searchParams.get("select_filters"));
          assert.deepEqual(filters.type, { in: ["instance"] });
          assert.equal(filters.day.gte % 86400, 0);
          assert.equal(filters.day.lte % 86400, 86399);
          if (state.vastCharges === "denied") return Response.json({}, { status: 403 });
          if (state.vastCharges === "pending") return Response.json({ success: true, results: [], next_token: null });
          if (!url.searchParams.has("after_token")) return Response.json({ success: true, next_token: "second-page",
            results: [{ type: "instance", source: "instance-123", amount: 9.99 }] });
          assert.equal(url.searchParams.get("after_token"), "second-page");
          return Response.json({ success: true, next_token: null, results: [{ type: "instance", source: "instance-33",
            amount: 0.122, items: [{ type: "gpu", amount: 0.05 }, { type: "disk", amount: 0.02 },
              { type: "bwd", amount: 0.05 }, { type: "bwu", amount: 0.002 }] }] });
        }
        case "/api/v0/bundles/": {
          if (state.vastCatalogError) return Response.json({}, { status: 503 });
          const query = JSON.parse(init.body);
          assert.equal(query.allocated_storage, 80);
          if (!state.multiGpu) assert.equal(query.gpu_name.eq, state.vastGpu ?? "RTX 4090");
          assert.equal(query.inet_down.gte, state.vastMinMbps);
          return Response.json({ offers: state.vastOffers.map(id => ({ id, gpu_name: query.gpu_name.eq, num_gpus: 1, gpu_ram: state.multiGpu ? 32768 : 24564,
            verification: "verified", rentable: true, rented: false, cpu_arch: "amd64", reliability2: 0.99,
            disk_space: 100, cuda_max_good: 12.8, inet_down: 1500, inet_down_cost: 0.01,
            search: { totalHour: 0.45, diskHour: 0.03 }, ...state.vastSpecs?.[id] })) });
        }
        case "/api/v1/instances/": {
          const filter = JSON.parse(url.searchParams.get("select_filters") ?? "{}");
          if (filter.label) assert.equal(filter.label.eq, state.vastLabel);
          const foreign = { ...current, id: 123, label: "customer-instance" };
          return Response.json({ success: true, next_token: null, instances: [foreign, ...(state.vastLabel && !state.vastRemoved ? [current] : [])] });
        }
        case "/api/v0/asks/96/":
        case "/api/v0/asks/97/": {
          assert.equal(init.method, "PUT");
          const setup = JSON.parse(init.body);
          assert.equal(setup.disk, 80);
          assert.equal(setup.runtype, "ssh_proxy");
          assert.equal(setup.cancel_unavail, true);
          assert.match(setup.label, /^rentgpu-fast-/);
          const error = state.vastOfferErrors.get(url.pathname);
          if (error) return Response.json(error.body, { status: error.status });
          state.vastLabel = setup.label;
          if (state.vastLostStart) throw new Error("response lost");
          return Response.json({ success: true, new_contract: 33 });
        }
        case "/api/v0/instances/33/": {
          if (init.method !== "DELETE") return Response.json({ instances: state.vastRemoved ? null : current });
          state.vastDeletes++;
          assert.equal(state.vastForeignLabel, false);
          return Response.json({ success: true });
        }
        default: assert.fail(`Unexpected fake Vast route: ${url.pathname}`);
      }
    }
    assert.equal(url.origin, "https://teraferma.io");
    state.requests.push([init?.method ?? "GET", url.pathname]);
    switch (url.pathname) {
      case "/api/account": {
        const amount = state.balance;
        await state.balanceGate;
        return Response.json({ verified: true, ssh_key_set: true, balance_rub: amount }, { status: state.accountStatus });
      }
      case "/api/offers":
        if (!apiToken) assert.equal(init?.headers.Authorization, undefined);
        state.catalogGpu.push(url.searchParams.get("gpu"));
        return Response.json({ offers: state.offers });
      case "/api/instances":
        if (init?.method !== "POST") return Response.json({ instances: state.created ? [instance()] : [] });
        assert.deepEqual(JSON.parse(init.body), { offer_id: state.offerId, template: "pytorch", disk: 80, ws_restore: false });
        state.startCount++;
        state.created = true;
        return Response.json({ id: 33 });
      case "/api/instances/33": return Response.json(instance());
      case "/api/instances/stop":
        state.releases.push(JSON.parse(init.body));
        if (state.rejectStop) throw new Error("response lost");
        return Response.json({ ok: true });
      default: assert.fail(`Unexpected fake provider route: ${url.pathname}`);
    }
  });

  await plugin({ providers: { register(value) { providers.push(value); } },
    settings: { define: () => ({ get: async () => (apiToken ? { apiToken } : {}), onChange() {}, async experimental_set() {} }) },
    storage: { database: () => db, migrate: (handle, sql) => sql.forEach(s => handle.exec(s)),
      kv: { get: async key => memory.get(key), set: async (key, value) => memory.set(key, value), delete: async key => memory.delete(key) } },
    rpc: { register(_contract, handlers) { actions = handlers; } }, cli: { register(command) { cli = command; } },
    sdk: { plugins: { async callRpc({ pluginId, method, input, outputSchema }) {
      notifications.push({ pluginId, method, input });
      if (state.notifyError) throw new Error("push unavailable");
      return outputSchema.parse({ ok: true, channels: state.notifyChannels ?? ["mobile"] });
    } } },
    background: { service(_name, handlers) { service = handlers; }, schedule(name, cron, run) {
      schedules.set(name, { cron, run });
    } }, onDispose(handler) { release = handler; },
  });
  const controller = new AbortController();
  const processing = service.start(controller.signal);
  t.after(async () => { controller.abort(); await processing; await release(); });

  const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
  await flush();
  const tick = async (ms = 3500) => { state.now += ms; state.wake(); await flush(); };
  return { actions, tick, memory, db, provider: providers[0], providers, cli, schedules, notifications };
}

test("price watch detects GPU-only thresholds on all profiles and groups six catalogs without renting", async t => {
  const { actions, cli, schedules, notifications, memory } = await fixture(t, null);
  const watch = schedules.get("gpu-price-alerts");
  assert.equal(watch.cron, "0 * * * *");
  const count = state.requests.length;
  await watch.run();
  assert.equal(state.requests.length, count);
  assert.equal(actions.status().gpuWatch.enabled, false);
  await actions.set_engine("seppia-dflash2");
  await actions.set_plan({ workMinutes: 120, setupMinutes: 10, sessionsPerWeek: 5, usdRub: 100 });
  state.multiGpu = true;
  const card = { ...offer, gpu: "rtx-3090", price: 30, disk_rub: 0.033344, traffic_rub: 0.45 };
  state.offers = [
    { ...card, id: 21 }, { ...card, id: 22, price: 30.01, traffic_rub: 0 },
    { ...card, id: 23, price: 20, verified: false }, { ...card, id: 24, price: 20, net_down: 500 },
    { ...offer, price: 45, id: 25 }, { ...offer, gpu: "rtx-5090", vram: 32, price: 70, id: 26 },
  ];
  const before = actions.status();
  const commands = [...state.commands];
  const start = state.requests.length;
  const after = await actions.set_gpu_watch(true);
  assert.deepEqual({ ...after, gpuWatch: before.gpuWatch }, before);
  const { latest, limits, channels } = after.gpuWatch;
  assert.deepEqual(limits, { "rtx-3090": 30, "rtx-4090": 45, "rtx-5090": 70 });
  assert.equal(latest.matches.length, 5);
  assert.deepEqual(latest.failed, []);
  const first = latest.matches.find(r => r.gpu === "rtx-3090");
  assert.equal(first.offerId, 21);
  assert.equal(first.hourlyRub.toFixed(2), "30.67");
  assert.equal(first.sessionRub.toFixed(2), "80.70");
  assert.equal(first.engine, "seppia-dflash2");
  assert.ok(latest.matches.filter(row => row.gpu === "rtx-5090").every(row => row.engine === "strata"));
  assert.deepEqual(channels, ["mobile"]);
  assert.deepEqual(state.catalogGpu.sort(), ["rtx-3090", "rtx-4090", "rtx-5090"]);
  assert.equal(state.requests.length - start, 6);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].pluginId, "push-notifications");
  assert.equal(notifications[0].method, "notifications.send");
  assert.match(notifications[0].input.body, /Тераферма 3090.+30.+80,7/);
  assert.match(notifications[0].input.body, /5090 · Strata/);
  assert.ok(notifications[0].input.body.length <= 180);
  const snapshot = await cli.run(["alerts", "--json"], {});
  assert.deepEqual(JSON.parse(snapshot.stdout), after.gpuWatch);
  assert.equal(state.requests.length - start, 6);
  assert.equal(memory.get("gpu-price-alerts-v1").sent.length, 5);
  state.offers[0].id = 111;
  await Promise.all([watch.run(), watch.run()]);
  assert.equal(notifications.length, 1);
  await actions.set_gpu_watch(false);
  const stop = state.requests.length;
  await watch.run();
  assert.equal(state.requests.length, stop);
  assert.equal(actions.status().gpuWatch.enabled, false);
  assert.deepEqual(state.commands, commands);
  assert.equal(state.startCount, 0);
  assert.equal(state.vastLabel, null);
  assert.equal(memory.has("managed-rental"), false);
  assert.ok(state.requests.slice(start).every(([,path]) => ["/api/offers", "/api/v0/bundles/"].includes(path)));
});

test("price watch retries missed deliveries, suppresses churn and alerts again after a gap or real drop", async t => {
  const { actions, schedules, notifications } = await fixture(t, null);
  const run = schedules.get("gpu-price-alerts").run;
  state.vastCatalogError = true;
  state.offers = [{ ...offer, price: 45 }];
  state.notifyChannels = [];
  let status = (await actions.set_gpu_watch(true)).gpuWatch;
  assert.equal(status.deliveryFailed, true);
  assert.equal(status.lastSentAt, null);
  assert.equal(status.latest.failed.length, 3);
  assert.equal(status.latest.matches.length, 1);
  state.notifyError = true;
  await run();
  assert.equal(actions.status().gpuWatch.deliveryFailed, true);
  state.notifyError = false;
  state.notifyChannels = ["web", "desktop"];
  await run();
  assert.equal(notifications.length, 3);
  assert.deepEqual(actions.status().gpuWatch.channels, ["web", "desktop"]);
  state.offers[0].price = 35;
  state.now += 59 * 60000;
  await run();
  assert.equal(notifications.length, 3);
  state.now += 60000;
  await run();
  assert.equal(notifications.length, 4);
  state.now += 6 * 3600000;
  await actions.set_plan({ workMinutes: 45, setupMinutes: 0, sessionsPerWeek: 1 });
  await run();
  assert.equal(notifications.length, 4);
  state.offers = [];
  await run();
  state.offers = [offer];
  await run();
  assert.equal(notifications.length, 4);
  state.offers = [];
  for (let i = 0; i < 3; i++) { state.now += 300000; await run(); }
  state.offers = [offer];
  await run();
  assert.equal(notifications.length, 5);
});

test("price watch ignores catalog outages, uses saved FX and does not alert from manual scans", async t => {
  const { actions, schedules, notifications, cli } = await fixture(t, null);
  state.multiGpu = true;
  state.offers = [];
  const plan = { workMinutes: 60, setupMinutes: 0, sessionsPerWeek: 1, usdRub: 200 };
  await actions.set_plan(plan);
  await actions.set_gpu_watch(true);
  assert.equal(notifications.length, 0);
  await actions.gpu_deals({ plan: { ...plan, usdRub: 50 } });
  assert.equal(notifications.length, 0);
  assert.equal(actions.gpu_price_history().lastAutoAt, null);
  await schedules.get("gpu-price-alerts").run();
  const calls = state.requests.length;
  const report = JSON.parse((await cli.run(["prices", "--json"], {})).stdout);
  assert.equal(report.series.length, 6);
  assert.ok(report.series.every(row => row.checks === 1));
  assert.ok(report.series.filter(row => row.provider === "vast").every(row => row.medianRub > 0));
  assert.equal(actions.status().gpuWatch.latest.matches.length, 0);
  assert.equal(state.requests.length, calls);
  await actions.set_plan({ ...plan, usdRub: 50 });
  const run = schedules.get("gpu-price-alerts").run;
  await run();
  assert.equal(notifications.length, 1);
  assert.equal(actions.status().gpuWatch.latest.matches.length, 3);
  state.vastCatalogError = true;
  state.now += 7 * 3600000;
  for (let i = 0; i < 4; i++) await run();
  state.vastCatalogError = false;
  await run();
  assert.equal(notifications.length, 1);
});

test("GPU deals compare full session costs for compatible cards without credentials or plan changes", async t => {
  const { actions, cli, memory } = await fixture(t, null);
  await actions.set_engine("seppia-dflash2");
  state.multiGpu = true;
  const card = { ...offer, gpu: "rtx-3090", price: 30, disk_rub: 0.033344, traffic_rub: 0.45 };
  state.offers = [
    offer, { ...card, id: 72 }, { ...card, id: 73, price: 25, traffic_rub: 3 },
    { ...card, id: 74, price: 40 }, { ...card, id: 75, price: 1, net_down: 900 },
  ];
  const original = actions.status();
  const commands = [...state.commands];
  const before = state.requests.length;
  const plan = { workMinutes: 120, setupMinutes: 10, sessionsPerWeek: 5, usdRub: 100 };
  const result = await actions.gpu_deals({ plan, dflash: true });
  assert.deepEqual(result.unavailable, []);
  assert.equal(result.deals.length, 4);
  assert.deepEqual(state.catalogGpu.sort(), ["rtx-3090", "rtx-4090"]);
  assert.deepEqual(state.requests.slice(before).sort(), [
    ["GET", "/api/offers"], ["GET", "/api/offers"], ["POST", "/api/v0/bundles/"], ["POST", "/api/v0/bundles/"],
  ]);
  const first = result.deals[0];
  assert.equal(first.offerId, 72);
  assert.equal(first.count, 3);
  assert.equal(first.sessionRub.toFixed(2), "80.70");
  assert.equal(first.workHourRub, first.sessionRub / 2);
  assert.equal(first.medianRub.toFixed(2), (first.sessionRub + 10 * 130 / 60).toFixed(2));
  assert.ok(first.belowMedianPct > 10);
  assert.equal(first.previousLowRub, null);
  assert.equal(first.breakEven, null);
  const other = result.deals.find(row => row.provider === "teraferma" && row.gpu === "rtx-4090");
  assert.equal(other.breakEven.gpu, "rtx-3090");
  assert.ok(other.breakEven.workMinutes > 0 && other.breakEven.workMinutes < plan.workMinutes);
  const equalPrice = other.hourlyRub * (other.breakEven.workMinutes + plan.setupMinutes) / 60 + other.downloadRub;
  assert.ok(Math.abs(equalPrice - first.sessionRub) < 1e-8);
  assert.ok(result.deals.filter(row => row.provider === "vast").every(row => row.breakEven === null));
  assert.equal(result.deals.at(-1).medianRub, null);
  assert.deepEqual(actions.status(), original);
  state.vastCatalogError = true;
  const partial = await actions.gpu_deals({ plan, dflash: true });
  assert.equal(partial.deals.length, 2);
  assert.equal(partial.deals[0].previousLowRub, first.sessionRub);
  assert.deepEqual(partial.unavailable.map(row => row.provider), ["vast", "vast"]);
  state.offers[0] = { ...offer, traffic_rub: 4 };
  const highTraffic = await actions.gpu_deals({ plan, dflash: true });
  assert.equal(highTraffic.deals[1].breakEven.workMinutes, 0);
  assert.match((await cli.run(["deals"], {})).stdout, /RTX 3090.+за сеанс/);
  assert.deepEqual(JSON.parse((await cli.run(["deals", "--json"], {})).stdout).plan, original.plan);
  assert.equal(memory.has("managed-rental"), false);
  assert.equal(state.startCount, 0);
  assert.equal(state.vastLabel, null);
  assert.deepEqual(state.commands, commands);
});

test("GPU history compares like plans, applies the current exchange rate and expires after seven days", async t => {
  const { actions, db } = await fixture(t, null);
  await actions.set_engine("strata");
  state.multiGpu = true;
  state.offers = [];
  const plan = { workMinutes: 60, setupMinutes: 0, sessionsPerWeek: 1, usdRub: 100 };
  const scan = (changes = {}) => actions.gpu_deals({ plan: { ...plan, ...changes }, dflash: false });
  const first = await scan();
  assert.deepEqual(first.deals.map(d => d.gpu).sort(), ["rtx-3090", "rtx-4090", "rtx-5090"]);
  assert.equal(first.unavailable.length, 3);
  assert.ok(first.unavailable.every(d => d.problem.includes("Нет подходящих")));
  const next = await scan({ usdRub: 80 });
  assert.equal(next.deals[0].previousLowRub.toFixed(2), (first.deals[0].sessionRub * 0.8).toFixed(2));
  assert.equal(db.prepare("SELECT count(*) AS n FROM gpu_session_lows").get().n, 3);
  assert.equal((await scan({ workMinutes: 90 })).deals[0].previousLowRub, null);
  state.now += 7 * 86400000;
  assert.equal((await scan()).deals[0].previousLowRub, null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM gpu_session_lows").get().n, 9);
});

test("BB CLI reads the cached status and compares public catalogs without renting", async t => {
  const { actions, cli, memory } = await fixture(t);
  const before = state.requests.length;
  const help = await cli.run(["compare", "--help"], {});
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /--json/);
  assert.match((await cli.run(["summary"], {})).stdout, /сервер выключен/);
  assert.deepEqual(JSON.parse((await cli.run(["status"], {})).stdout), actions.status());
  assert.deepEqual(JSON.parse((await cli.run(["history"], {})).stdout), []);
  assert.equal(state.requests.length, before);

  const comparison = await cli.run(["compare"], {});
  assert.equal(comparison.exitCode, 0);
  assert.match(comparison.stdout, /Тераферма.+₽\/спринт/);
  assert.match(comparison.stdout, /Vast\.ai.+₽\/спринт/);
  assert.deepEqual(state.requests.slice(before).sort(), [["GET", "/api/offers"], ["POST", "/api/v0/bundles/"]]);

  state.vastCatalogError = true;
  const result = await cli.run(["compare", "--json"], {});
  assert.equal(result.exitCode, 0);
  const quotes = JSON.parse(result.stdout).quotes;
  assert.ok(quotes.find(quote => quote.provider === "teraferma").costs.sessionRub > 0);
  assert.equal(quotes.find(quote => quote.provider === "vast").costs, null);
  assert.equal((await cli.run(["start"], {})).exitCode, 1);
  assert.equal(memory.has("managed-rental"), false);
  assert.equal(state.startCount, 0);
  assert.equal(state.vastLabel, null);
});

test("quotes Vast in USD without a key, then runs the managed SSH and confirmed stop lifecycle", async t => {
  const { actions, tick, memory } = await fixture(t);
  const selected = await actions.set_provider("vast");
  assert.equal(selected.currency, "USD");
  assert.equal(selected.balanceAmount, null);
  assert.equal(selected.configured, false);
  assert.equal(memory.get("rental-provider"), "vast");
  const quote = await actions.preflight(null);
  assert.equal(quote.provider, "vast");
  assert.equal(quote.offer.hourly, 0.45);
  assert.equal(quote.offer.firstHour, 0.45 + 0.01 * quote.offer.downloadGb);
  assert.equal(quote.estimate.session, 4 * 0.45 + 0.01 * quote.offer.downloadGb);
  assert.equal(quote.estimate.coversSession, null);
  assert.equal(quote.offer.hourlyRub, undefined);
  assert.match(quote.problem, /Подключите аккаунт/);
  assert.equal(state.vastLabel, null);
  const configured = await actions.configure_vast("vast-mock-key-1234567");
  assert.equal(configured.balanceAmount, 8.25);
  assert.equal(configured.balanceRub, null);
  await actions.start(null);
  assert.equal(memory.get("managed-rental").provider, "vast");
  assert.equal(memory.get("managed-rental").label, state.vastLabel);
  assert.match((await actions.set_provider("teraferma")).message, /между арендами/);
  await tick(21000);
  assert.ok(state.commands.some(command => command.includes("root@ssh5.vast.ai") && command.includes("HostKeyAlias=vast-qwen-33")));
  await tick();
  assert.equal(actions.status().phase, "ready");
  await actions.refresh_receipt(null);
  assert.ok(state.requests.every(([, path]) => path !== "/api/v0/charges/"));
  assert.equal(actions.status().hourlyAmount, 0.45);
  assert.equal(actions.status().metrics.prefill_s, 0.12);
  assert.equal(actions.status().metrics.prompt_tokens, 196000);
  assert.equal(actions.status().metrics.reused_tokens, 195000);
  await actions.stop(null);
  assert.equal(state.vastDeletes, 1);
  assert.equal(actions.status().phase, "stopping");
  await tick();
  assert.equal(actions.status().phase, "stopping");
  state.vastRemoved = true;
  await tick();
  assert.equal(actions.status().phase, "off");
  assert.equal(actions.status().lastStop, "manual");
  const receipt = actions.status().lastReceipt;
  assert.equal(receipt.provider, "vast");
  assert.equal(receipt.reportedGpu, "rtx-4090");
  assert.ok(receipt.requestedAt <= receipt.readyAt && receipt.readyAt <= receipt.stoppedAt);
  assert.equal(receipt.rentalAmount, null);
  assert.equal(receipt.trafficAmount, null);
  assert.deepEqual(memory.get("rental-receipts"), [receipt]);
  const pending = await actions.refresh_receipt(null);
  assert.deepEqual(pending.lastReceipt, receipt);
  state.vastCharges = "paid";
  const paid = await actions.refresh_receipt(null);
  assert.equal(paid.lastReceipt.totalAmount, 0.122);
  assert.equal(paid.lastReceipt.rentalAmount, 0.07);
  assert.ok(Math.abs(paid.lastReceipt.trafficAmount - 0.052) < 1e-10);
  assert.equal(paid.lastReceipt.chargesCheckedAt, state.now);
  assert.deepEqual(memory.get("rental-receipts"), [paid.lastReceipt]);
  state.vastCharges = "denied";
  const denied = await actions.refresh_receipt(null);
  assert.equal(denied.invalidToken, false);
  assert.match(denied.message, /billing_read/);
  assert.deepEqual(denied.lastReceipt, paid.lastReceipt);
  const original = await actions.set_provider("teraferma");
  assert.equal(original.currency, "RUB");
  assert.equal(original.configured, true);
  assert.notEqual(original.balanceAmount, 8.25);
});

test("recovers a lost Vast launch by its exact label and refuses to delete a foreign instance", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_provider("vast");
  await actions.configure_vast("vast-mock-key-1234567");
  state.vastLostStart = true;
  await actions.start(null);
  assert.equal(memory.get("managed-rental").id, undefined);
  assert.equal(state.vastDeletes, 0);
  await actions.stop(null);
  assert.equal(memory.get("managed-rental").cancelPending, true);
  await tick();
  assert.equal(memory.get("managed-rental").id, 33);
  state.vastForeignLabel = true;
  await tick();
  assert.equal(state.vastDeletes, 0);
  assert.match(actions.status().message, /без метки этой аренды/);
  state.vastForeignLabel = false;
  await tick();
  assert.equal(state.vastDeletes, 1);
});

test("falls through a documented unavailable Vast offer without treating an invalid request as unavailable", async t => {
  const { actions, memory } = await fixture(t);
  await actions.set_provider("vast");
  await actions.configure_vast("vast-mock-key-1234567");
  state.vastOffers = [96, 97];
  const errors = state.vastOfferErrors;
  errors.set("/api/v0/asks/96/", { status: 400, body: { error: "invalid_args",
    msg: "error 400/3467: Invalid request with private provider details" } });
  const rejected = await actions.start_benchmark({ minutes: 32, maxUsd: 0.75 });
  assert.equal(rejected.phase, "off");
  assert.match(rejected.message, /400\/3467/);
  assert.doesNotMatch(rejected.message, /private provider details/);
  assert.ok(!state.requests.some(([method, path]) => method === "PUT" && path === "/api/v0/asks/97/"));

  errors.set("/api/v0/asks/96/", { status: 404, body: { error: "invalid_args",
    msg: "error 404/3603: no_such_ask Instance type by id 96 is not available." } });
  const started = await actions.start_benchmark({ minutes: 32, maxUsd: 0.75 });
  assert.equal(started.phase, "benchmark");
  assert.equal(memory.get("managed-rental").offerId, 97);
  assert.equal(memory.get("managed-rental").label, state.vastLabel);
});

test("enforces the benchmark quote and deadline without setting up a chat engine", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_provider("vast");
  await actions.configure_vast("vast-mock-key-1234567");
  const limited = await actions.start_benchmark({ minutes: 30, maxUsd: 0.4 });
  assert.equal(limited.phase, "off");
  assert.match(limited.message, /в пределах бюджета замера/i);
  assert.equal(state.vastLabel, null);
  state.vastMinMbps = 1250;
  const started = await actions.start_benchmark({ minutes: 30, maxUsd: 0.75, minMbps: 1250 });
  assert.equal(started.phase, "benchmark");
  assert.equal(started.deadline, state.now + 30 * 60_000);
  assert.equal(started.engine, null);
  assert.equal(memory.get("managed-rental").minMbps, 1250);
  assert.equal((await actions.benchmark_access()).ssh, null);
  await tick();
  assert.deepEqual((await actions.benchmark_access()).ssh, { host: "ssh5.vast.ai", user: "root", port: 33001 });
  assert.ok(state.commands.length === 0);
  assert.equal(state.accepting, false);
  await tick(30 * 60_000);
  assert.equal(actions.status().phase, "stopping");
  assert.equal(state.vastDeletes, 1);
  assert.equal((await actions.benchmark_access()).ssh, null);
  state.vastRemoved = true;
  await tick();
  assert.equal(actions.status().phase, "off");
  assert.equal(await actions.benchmark_access(), null);
  assert.equal(memory.get("rental-receipts")[0].reason, "limit");
});

test("runs a timed Vast benchmark alongside a busy Teraferma session", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_provider("vast");
  await actions.configure_vast("vast-mock-key-1234567");
  await actions.set_provider("teraferma");
  await actions.start(null);
  await tick();
  await tick();
  assert.equal(actions.status().phase, "ready");
  const work = memory.get("managed-rental");
  const request = { minutes: 1, maxUsd: 0.4 };
  assert.equal((await actions.start_isolated_benchmark({ ...request, maxUsd: 0.1 })).phase, "off");
  const benchmark = await actions.start_isolated_benchmark(request);
  assert.equal(benchmark.phase, "starting");
  assert.equal(benchmark.ssh, null);
  await tick();
  assert.equal(actions.isolated_benchmark_status().ssh.host, "ssh5.vast.ai");
  state.active = 1;
  await tick(60_000);
  assert.equal(actions.isolated_benchmark_status().phase, "stopping");
  assert.equal(actions.isolated_benchmark_status().ssh, null);
  assert.equal(state.vastDeletes, 1);
  state.vastRemoved = true;
  await tick();
  assert.equal(actions.isolated_benchmark_status().phase, "off");
  state.vastCharges = "posted";
  assert.equal((await actions.refresh_isolated_benchmark_receipt()).receipt.totalAmount, 0.122);
  assert.equal(actions.status().phase, "ready");
  assert.equal(actions.status().provider, "teraferma");
  assert.equal(actions.status().active, 1);
  assert.deepEqual(memory.get("managed-rental"), work);
  assert.deepEqual(state.releases, []);
});

test("recovers the ID of an isolated Vast rental when its creation response is lost", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_provider("vast");
  await actions.configure_vast("vast-mock-key-1234567");
  state.vastLostStart = true;
  const pending = await actions.start_isolated_benchmark({ minutes: 12, maxUsd: 0.75 });
  assert.equal(pending.phase, "starting");
  assert.equal(pending.id, null);
  assert.equal((await actions.start(null)).phase, "off");
  assert.equal(state.requests.filter(([method]) => method === "PUT").length, 1);
  await actions.stop_isolated_benchmark();
  assert.equal(memory.get("isolated-vast-benchmark").lease.id, 33);
  await tick();
  assert.equal(state.vastDeletes, 1);
  assert.equal(actions.isolated_benchmark_status().ssh, null);
  state.vastRemoved = true;
  await tick();
  assert.equal(actions.isolated_benchmark_status().phase, "off");
});

test("quotes disk and transfer without renting, then checks live prices and balance again on start", async t => {
  const { actions, memory } = await fixture(t);
  state.requests.length = 0;
  state.balance = 62;
  state.offers.push({ ...offer, id: 72, price: 10, traffic_rub: null }, { ...offer, id: 73, price: 10, disk_rub: null });
  const estimate = await actions.preflight(null);
  const downloadGb = 31.671330184;
  assert.deepEqual(estimate.offer, { id: 71, hourly: 47, diskHourly: 10, networkMbps: 1500,
    specs: { vramGiB: 24, memoryGBs: undefined, pcieGBs: undefined, ramGiB: undefined,
      cpuCores: undefined, cpuGHz: undefined, diskMBs: undefined }, reliability: 0.99, premium: 0,
    trafficRate: 0.5, downloadGb, download: downloadGb * 0.5, firstHour: 47 + downloadGb * 0.5, checkedAt: state.now,
    hourlyRub: 47, diskHourlyRub: 10, downloadRub: downloadGb * 0.5, firstHourRub: 47 + downloadGb * 0.5 });
  assert.match(estimate.problem, /63 ₽/);
  assert.deepEqual(state.requests, [["GET", "/api/instances"], ["GET", "/api/offers"], ["GET", "/api/account"]]);
  assert.equal(state.commands.length, 0);
  assert.ok(!memory.has("managed-rental"));
  assert.match((await actions.start(null)).message, /63 ₽/);
  assert.equal(state.startCount, 0);
  state.offers[0].traffic_rub = 0;
  const updated = await actions.preflight(null);
  assert.equal(updated.offer.download, 0);
  assert.equal(updated.offer.firstHour, 47);
  assert.equal(updated.problem, null);
  state.offers[0].traffic_rub = 0.5;
  assert.match((await actions.start(null)).message, /63 ₽/);
  assert.equal(state.startCount, 0);
  state.balance = 100;
  await actions.start(null);
  assert.equal(state.startCount, 1);
  assert.equal(memory.get("managed-rental").offerId, updated.offer.id);
});

test("compares public catalogs in rubles without account calls and keeps a quote if the other catalog fails", async t => {
  const { actions, memory } = await fixture(t, null);
  const plan = { workMinutes: 120, setupMinutes: 10, sessionsPerWeek: 5, usdRub: 110 };
  await actions.set_plan(plan);
  const comparison = await actions.compare_providers({ dflash: false });
  const [tera, vast] = comparison.quotes;
  assert.deepEqual(comparison.plan, plan);
  assert.equal(comparison.usdRub, 110);
  assert.equal(comparison.minMbps, 1000);
  assert.equal(tera.costs.hourlyRub, 47);
  assert.equal(vast.costs.hourlyRub, 0.45 * plan.usdRub);
  assert.equal(vast.costs.downloadRub, 30.881001760 * 0.01 * plan.usdRub);
  assert.ok(Math.abs(vast.costs.sessionRub - (vast.costs.hourlyRub * 130 / 60 + vast.costs.downloadRub)) < 1e-10);
  assert.ok(Math.abs(vast.costs.monthRub - vast.costs.sessionRub * plan.sessionsPerWeek * 52 / 12) < 1e-10);
  assert.deepEqual(state.requests, [["GET", "/api/offers"], ["POST", "/api/v0/bundles/"]]);

  const publicQuote = await actions.preflight({ rebuild: true, dflash: false });
  assert.equal(publicQuote.estimate.session, tera.costs.sessionRub);
  assert.equal(publicQuote.estimate.coversSession, null);
  assert.match(publicQuote.problem, /Подключите аккаунт Тераферма/);
  state.vastCatalogError = true;
  const partial = await actions.compare_providers({ dflash: false });
  assert.deepEqual(partial.quotes[0], tera);
  assert.equal(partial.quotes[1].costs, null);
  assert.match(partial.quotes[1].problem, /Каталог временно недоступен/);
  assert.equal(actions.status().phase, "off");
  assert.equal(memory.has("managed-rental"), false);
});

test("hardware ranking respects the exact premium boundary and prefers memory over small speed differences", () => {
  const plan = { workMinutes: 60, setupMinutes: 0, sessionsPerWeek: 1 };
  for (const hostPremiumPct of [-1, 1.5, 101]) {
    assert.equal(rentalPlanSchema.safeParse({ ...plan, hostPremiumPct }).success, false);
  }
  const cheap = { id: 1, hourly: 20, download: 0, reliability: 0.99, networkMbps: 5000,
    specs: { vramGiB: 24, memoryGBs: 881, ramGiB: 32, pcieGBs: 12 } };
  const highRam = { ...cheap, id: 2, hourly: 21, networkMbps: 1500,
    specs: { ...cheap.specs, memoryGBs: 878, ramGiB: 64 } };
  const fasterBus = { ...highRam, id: 3, specs: { ...highRam.specs, pcieGBs: 24 } };
  const unreliable = { ...fasterBus, id: 4, reliability: 0.87 };
  const over = { ...fasterBus, id: 5, hourly: 21.01, specs: { ...fasterBus.specs, vramGiB: 32 } };
  const offers = [cheap, unreliable, highRam, over, fasterBus];
  assert.deepEqual(selectHosts(offers, 1, 5).ranked.map(o => o.id), [3, 2, 1, 4]);
  assert.deepEqual(selectHosts(offers, 1).ranked, [cheap]);
  assert.deepEqual(selectHosts(offers, 1, 5, 20.99).ranked, [cheap]);
  assert.deepEqual(selectHosts([], 1).ranked, []);
});

test("ranks Teraferma hardware within the session premium and rechecks balance and manual offers", async t => {
  const { actions, memory } = await fixture(t);
  state.balance = 300;
  state.offers = [
    { ...offer, net_down: 5000, mem_bw: 720, ram: 32, traffic_rub: 0 },
    { ...offer, id: 72, mem_bw: 840, ram: 48, traffic_rub: 0, pcie: "unknown" },
    { ...offer, id: 73, mem_bw: 880, ram: 64, pcie: 21, cpu_cores: 16, cpu_ghz: 4, disk_bw: 1300, price: 39, traffic_rub: 0 },
    { ...offer, id: 74, mem_bw: 990, price: 34, traffic_rub: 1 },
    { ...offer, id: 75, mem_bw: 1100, price: 38, num_gpus: 2 },
  ];
  assert.equal((await actions.preflight(null)).offer.id, 72);
  await actions.set_plan({ workMinutes: 240, setupMinutes: 0, sessionsPerWeek: 5, hostPremiumPct: 5 });
  const quote = await actions.preflight(null);
  assert.equal(quote.offer.id, 73);
  assert.equal(quote.offer.premium, 8);
  assert.deepEqual(quote.offer.specs, { vramGiB: 24, memoryGBs: 880, pcieGBs: 21, ramGiB: 64,
    cpuCores: 16, cpuGHz: 4, diskMBs: 1300 });
  const comparison = await actions.compare_providers(null);
  assert.equal(comparison.quotes[0].costs.sessionRub, quote.estimate.session);
  assert.equal((await actions.preflight({ rebuild: true, preferOffer: 71 })).offer.id, 71);
  state.balance = 190;
  assert.equal((await actions.preflight(null)).offer.id, 72);
  state.balance = 300;
  state.offerId = 73;
  await actions.start(null);
  assert.equal(memory.get("managed-rental").offerId, 73);
});

test("Vast public quote and launch use GPU bandwidth and normalized per-instance RAM", async t => {
  const { actions, memory } = await fixture(t);
  await actions.set_provider("vast");
  state.vastOffers = [96, 97];
  state.vastSpecs = {
    96: { gpu_mem_bw: 760, inet_down: 5000 },
    97: { gpu_mem_bw: 877.1, pcie_bw: 11, cpu_ram: 64512, gpu_max_power: 450,
      cpu_cores: 64, cpu_cores_effective: 16, cpu_ghz: 3.6, disk_bw: 3304 },
  };
  const quote = await actions.preflight(null);
  assert.equal(quote.offer.id, 97);
  assert.deepEqual(quote.offer.specs, { vramGiB: 24564 / 1024, memoryGBs: 877.1, pcieGBs: 11,
    ramGiB: 63, powerW: 450, cpuCores: 16, cpuGHz: 3.6, diskMBs: 3304 });
  await actions.configure_vast("vast-mock-key-1234567");
  await actions.start(null);
  assert.equal(memory.get("managed-rental").offerId, 97);
});

test("a taken offer cannot raise the premium ceiling on the next attempt", async t => {
  const { actions, memory } = await fixture(t);
  await actions.set_provider("vast");
  await actions.configure_vast("vast-mock-key-1234567");
  await actions.set_plan({ workMinutes: 60, setupMinutes: 0, sessionsPerWeek: 1, hostPremiumPct: 5 });
  state.vastOffers = [96, 97];
  state.vastSpecs = { 97: { gpu_mem_bw: 900, search: { totalHour: 0.50, diskHour: 0.03 } } };
  state.vastOfferErrors.set("/api/v0/asks/96/", { status: 404, body: { error: "invalid_args",
    msg: "error 404/3603: no_such_ask Instance type by id 96 is not available." } });
  const result = await actions.start(null);
  assert.equal(result.phase, "off");
  assert.ok(state.requests.some(([, path]) => path === "/api/v0/asks/96/"));
  assert.ok(!state.requests.some(([, path]) => path === "/api/v0/asks/97/"));
  assert.equal(memory.get("managed-rental"), null);
});

test("manual selection cannot bypass the premium at preflight or booking", async t => {
  const { actions } = await fixture(t);
  state.balance = 500;
  state.offers = [{ ...offer, price: 40, traffic_rub: 0 }, { ...offer, id: 72, price: 50, traffic_rub: 0 }];
  const plan = { workMinutes: 240, setupMinutes: 0, sessionsPerWeek: 5 };
  for (const hostPremiumPct of [0, 5]) {
    await actions.set_plan({ ...plan, hostPremiumPct });
    const selection = { rebuild: true, preferOffer: 72 };
    assert.match((await actions.preflight(selection)).problem, /превышает лимит/);
    assert.match((await actions.start(selection)).message, /превышает лимит/);
    assert.equal(state.startCount, 0);
    assert.ok(!state.requests.some(([method, path]) => method === "POST" && path === "/api/instances"));
  }
});

test("opt-in cutoff includes setup time and stops even during an active request", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_plan({ workMinutes: 2, setupMinutes: 1, sessionsPerWeek: 1, stopAfterPlan: true });
  const status = await actions.start(null);
  assert.equal(status.limitAt, state.now + 180000);
  assert.equal(memory.get("managed-rental").limitAt, status.limitAt);
  state.active = 1;
  await tick(179000);
  assert.equal(state.releases.length, 0);
  await tick(1000);
  assert.equal(state.releases.length, 1);
  assert.equal(memory.get("managed-rental").stopping, "limit");
});

test("money guard rejects an over-budget session and honors actual charges", async t => {
  const { actions, tick, memory } = await fixture(t);
  const plan = { workMinutes: 60, setupMinutes: 0, sessionsPerWeek: 1, maxRentalRub: 60 };
  await actions.set_plan(plan);
  assert.match((await actions.start(null)).message, /лимит расходов/);
  assert.equal(state.startCount, 0);
  await actions.set_plan({ ...plan, maxRentalRub: 70 });
  await actions.start(null);
  state.rentalCost = 69;
  await tick();
  assert.equal(memory.get("managed-rental").stopping, "limit");
});

test("Vast stores a dollar cutoff including one transfer at the selected exchange rate", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_provider("vast");
  await actions.configure_vast("vast-mock-key-1234567");
  const plan = { workMinutes: 30, setupMinutes: 0, sessionsPerWeek: 1, usdRub: 100, maxRentalRub: 50 };
  await actions.set_plan(plan);
  assert.match((await actions.preflight(null)).problem, /лимит расходов/);
  await actions.set_plan({ ...plan, maxRentalRub: 60 });
  const { limitAt } = await actions.start(null);
  assert.equal(memory.get("managed-rental").spend.amount, 0.6);
  assert.equal(limitAt, state.now + Math.floor((0.6 - 31.671330184 * 0.01) / 0.45 * 3600000));
  await tick(limitAt - state.now);
  assert.equal(state.vastDeletes, 1);
});

test("the free retry after a network failure keeps the original session ceiling", async t => {
  const { actions, tick, memory } = await fixture(t);
  state.providerBilling = false;
  state.freeStop = true;
  state.actualMbps = 200;
  await actions.start(null);
  await tick();
  assert.equal(memory.get("managed-rental").stopping, "network");
  state.providerStatus = "stopped";
  state.created = false;
  state.offers = [{ ...offer, id: 76, price: 42 }];
  state.offerId = 76;
  await tick();
  assert.equal(actions.status().phase, "off");
  assert.match(actions.status().message, /пределах исходной цены/);
  assert.equal(state.startCount, 1);
});

test("ranks a two-hour sprint by total cost and uses the same saved plan at launch", async t => {
  const { actions, memory } = await fixture(t);
  state.offers.push({ ...offer, id: 76, price: 42, net_down: 1200, traffic_rub: 0 });
  assert.equal((await actions.preflight(null)).offer.id, 71);

  const plan = { workMinutes: 120, setupMinutes: 10, sessionsPerWeek: 5 };
  const saved = await actions.set_plan(plan);
  assert.deepEqual(saved.plan, plan);
  assert.deepEqual(memory.get("rental-plan"), plan);
  const quote = await actions.preflight(null);
  assert.equal(quote.offer.id, 76);
  assert.equal(quote.offer.firstHour, 52);
  assert.deepEqual(quote.plan, plan);
  const session = 52 * 130 / 60;
  assert.ok(Math.abs(quote.estimate.session - session) < 1e-10);
  assert.ok(Math.abs(quote.estimate.month - session * 5 * 52 / 12) < 1e-10);
  assert.equal(quote.estimate.coversSession, false);
  assert.equal(quote.problem, null);
  assert.equal(state.startCount, 0);

  state.balance = 200;
  state.offerId = 76;
  await actions.start(null);
  assert.equal(state.startCount, 1);
  assert.equal(memory.get("managed-rental").offerId, quote.offer.id);
  const locked = await actions.set_plan({ ...plan, workMinutes: 240 });
  assert.match(locked.message, /между арендами/);
  assert.deepEqual(locked.plan, plan);
});

test("uses the draft-free transfer estimate for a cold start and stops after a launch failure", async t => {
  const { actions, tick } = await fixture(t);
  state.balance = 62.6;
  assert.match((await actions.preflight(null)).problem, /63 ₽/);
  const preview = await actions.preflight({ rebuild: true, dflash: false });
  assert.equal(preview.offer.downloadGb, 30.88100176);
  assert.equal(preview.problem, null);
  await actions.generation(options);
  assert.equal((await actions.preflight(null)).offer.downloadGb, preview.offer.downloadGb);
  state.setupStage = "missing";
  await actions.start(null);
  await tick();
  assert.equal(state.startCount, 1);
  assert.ok(state.commands.some(call => call.at(-1).includes("nohup bash prepare-cloud.sh off ")));
  state.setupStage = "serve-failed";
  await tick(20_001);
  await tick();
  assert.equal(actions.status().phase, "stopping");
  assert.match(actions.status().message, /Движок Qwen завершился с ошибкой/);
  assert.deepEqual(state.releases, [{ id: 33, save: false }]);
});

test("estimates download time from observed weight growth and drops a stale estimate", async t => {
  const { actions, tick } = await fixture(t);
  state.setupStage = "preparing 1000000000";
  await actions.start(null);
  await tick();
  assert.ok(actions.status().download > 0);
  assert.equal(actions.status().downloadEtaSeconds, null);
  state.setupStage = "preparing 2000000000";
  await tick(20_000);
  assert.equal(actions.status().downloadMbps, 400);
  assert.equal(actions.status().downloadEtaSeconds, 578);
  await tick(61_000);
  assert.equal(actions.status().downloadEtaSeconds, null);
  assert.equal(actions.status().downloadMbps, null);
  state.setupStage = "preparing 30881001760";
  await tick(20_000);
  assert.equal(actions.status().download, 1);
  assert.equal(actions.status().downloadEtaSeconds, null);
});

test("checks balance once when off, refreshes on demand, and keeps the last amount after a transient failure", async t => {
  const { actions, tick } = await fixture(t);
  assert.equal(actions.status().balanceRub, 100);
  const checkedAt = actions.status().balanceCheckedAt;
  state.balance = 88.52;
  await tick(90_000);
  await tick(90_000);
  assert.equal(state.requests.length, 1);
  assert.equal(actions.status().balanceCheckedAt, checkedAt);
  assert.equal((await actions.refresh_balance()).balanceRub, 88.52);
  const lastGoodCheck = state.now;
  state.now += 4000;
  state.accountStatus = 503;
  const stale = await actions.refresh_balance();
  assert.equal(stale.balanceRub, 88.52);
  assert.equal(stale.balanceUnavailable, true);
  assert.equal(stale.balanceCheckedAt, lastGoodCheck);
  state.accountStatus = 200;
  state.balance = 0;
  const fresh = await actions.refresh_balance();
  assert.equal(fresh.balanceRub, 0);
  assert.equal(fresh.balanceUnavailable, false);
  assert.equal(fresh.phase, "off");
  assert.ok(state.requests.every(([method, path]) => method === "GET" && path === "/api/account"));
});

test("pauses balance polling after two unchanged readings and resumes when a manual refresh finds a change", async t => {
  const { actions, tick } = await fixture(t);
  const accountChecks = () => state.requests.filter(([, path]) => path === "/api/account").length;
  await actions.start(null);
  const checksAtStart = accountChecks();
  await tick(30_001);
  assert.equal(accountChecks(), checksAtStart + 1);
  await tick(30_001);
  assert.equal(accountChecks(), checksAtStart + 2);
  await tick(30_001);
  assert.equal(accountChecks(), checksAtStart + 2);
  assert.equal((await actions.refresh_balance()).balanceRub, 100);
  await tick(30_001);
  assert.equal(accountChecks(), checksAtStart + 3);
  state.balance = 94;
  assert.equal((await actions.refresh_balance()).balanceRub, 94);
  state.balance = 91;
  await tick(30_001);
  assert.equal(accountChecks(), checksAtStart + 5);
  assert.equal(actions.status().balanceRub, 91);
});

test("saves the next context independently and adjusts an output limit that no longer fits", async t => {
  const { actions, memory } = await fixture(t);
  const original = { ...options, maxOutput: 32768 };
  await actions.generation(original);
  const smaller = { ...original, context: 32768, maxOutput: 16384 };
  assert.deepEqual((await actions.set_context(32768)).generation, smaller);
  assert.deepEqual(memory.get("generation-options"), smaller);
  assert.ok(state.commands.some(call => call[0] === "/usr/bin/python3" && call.includes("32768") && call.includes("16384")));
  assert.equal(state.startCount, 0);
});

test("launches the 1M context on Strata and blocks an incompatible engine before provider calls", async t => {
  const { actions, tick, memory } = await fixture(t);
  const long = { ...options, context: 1048576 };
  await actions.generation(options);
  assert.deepEqual((await actions.set_context(long.context)).generation, long);
  const seppia = { rebuild: true, engine: "seppia" };
  const requestCount = state.requests.length;
  assert.match((await actions.preflight(seppia)).problem, /больше 200K выберите Strata/);
  assert.match((await actions.start(seppia)).message, /больше 200K выберите Strata/);
  assert.match((await actions.attach({ id: 33, minMbps: 1000, engine: "seppia" })).message, /больше 200K выберите Strata/);
  assert.equal(state.requests.length, requestCount);
  assert.equal(state.startCount, 0);
  await actions.start(null);
  await tick();
  assert.deepEqual(memory.get("managed-rental").generation, long);
  assert.ok(state.commands.some(call => call.at(-1) === "bash /workspace/qwen4-strata/start-cloud.sh 1048576 off"));
  state.healthContext = long.context;
  await tick();
  assert.equal(actions.status().phase, "ready");
});

test("saves the agent limit while a 400K Seppia rental is active", async t => {
  const { actions, tick, memory } = await fixture(t);
  assert.equal(actions.status().agentLimit, 3);
  assert.equal(state.agentLimit, 3);
  await actions.set_engine("seppia-dflash2");
  await actions.set_context(409600);
  await actions.start(null);
  state.drafter = "dflash2";
  state.healthContext = 409600;
  await tick();
  await tick();
  assert.equal(actions.status().phase, "ready");
  assert.equal(state.availableMiB, 1472);
  assert.equal(actions.status().gpu.temperature, 54);
  state.active = 2;
  const rental = memory.get("managed-rental");
  const status = await actions.set_agent_limit(1);
  assert.equal(status.agentLimit, 1);
  assert.equal(status.active, 2);
  assert.equal(status.generation.context, 409600);
  assert.equal(state.agentLimit, 1);
  assert.equal(memory.get("agent-limit"), 1);
  assert.deepEqual(memory.get("managed-rental"), rental);
  assert.deepEqual(state.releases, []);
});

test("saves a 64K output limit for ready Seppia without restarting inference", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_engine("seppia-dflash2");
  await actions.set_context(409600);
  await actions.start(null);
  state.drafter = "dflash2";
  state.healthContext = 409600;
  await tick();
  await tick();
  const before = actions.status();
  assert.equal(before.phase, "ready");
  assert.equal(before.generation.context, 409600);
  state.active = 1;
  const requestCount = state.requests.length;
  const commandCount = state.commands.length;
  const status = await actions.generation({ ...before.generation, maxOutput: 65536 });
  assert.equal(status.phase, "ready");
  assert.equal(status.serverId, before.serverId);
  assert.equal(status.billingAt, before.billingAt);
  assert.equal(status.active, 1);
  assert.equal(status.generation.maxOutput, 65536);
  assert.deepEqual(state.generation, status.generation);
  assert.deepEqual(memory.get("managed-rental").generation, status.generation);
  assert.equal(memory.get("generation-options").maxOutput, 65536);
  assert.equal(state.requests.length, requestCount);
  const [sync] = state.commands.slice(commandCount);
  assert.equal(sync[0], "/usr/bin/python3");
  assert.deepEqual(sync.slice(-6), ["--context", "409600", "--max-tokens", "65536", "--profile", "seppia-dflash2"]);
  const rejection = await actions.generation({ ...status.generation, context: 1048576 });
  assert.match(rejection.message, /во время аренды можно изменить только лимит/i);
  assert.deepEqual(rejection.generation, status.generation);
});

test("keeps the Seppia profile separate and respects an explicit 200K selection", async t => {
  const { actions, tick, memory } = await fixture(t);
  const previous = { ...options, context: 1048576 };
  await actions.generation(previous);
  const expected = { ...previous, context: 204800, dflash: true };
  assert.equal((await actions.set_engine("seppia-dflash2")).generation.context, 409600);
  const selected = await actions.set_context(204800);
  assert.equal(selected.selectedEngine, "seppia-dflash2");
  assert.deepEqual(selected.generation, expected);
  assert.deepEqual(memory.get("generation-options"), previous);
  assert.equal(memory.get("engine-profile"), "seppia-dflash2");
  await actions.set_engine("strata");
  assert.deepEqual(actions.status().generation, previous);
  await actions.set_engine("seppia-dflash2");

  const quote = await actions.preflight({ rebuild: true, dflash: false });
  assert.equal(quote.problem, null);
  assert.equal(quote.offer.downloadGb, 31.671330184);
  state.setupStage = "missing";
  await actions.start(null);
  await tick();
  assert.deepEqual(memory.get("managed-rental").generation, expected);
  assert.ok(state.commands.some(call => call[0] === "/usr/bin/scp" && call.some(arg => arg.endsWith("/runtime-context.sha256"))));
  assert.ok(state.commands.some(call => call.at(-1).includes("prepare-cloud.sh dflash2 context")));
  state.setupStage = "ready";
  await tick(21_000);
  assert.ok(state.commands.some(call => call.at(-1) === "bash /workspace/qwen4-seppia-dflash2/start-cloud.sh 8098 204800 dflash2"));
  await tick();
  assert.equal(actions.status().ready, false);
  state.drafter = "dflash2";
  await tick();
  assert.equal(actions.status().ready, true);
  assert.equal(actions.status().engine, "seppia-dflash2");

  state.active = 1;
  const commands = state.commands.length;
  for (const context of [1048576, 409600]) {
    const pending = await actions.set_context(context);
    assert.equal(pending.nextContext, context);
    assert.equal(pending.active, 1);
    assert.deepEqual(pending.generation, expected);
    assert.deepEqual(state.generation, expected);
    assert.deepEqual(memory.get("managed-rental").generation, expected);
    assert.equal(memory.get("seppia-context"), context);
  }
  assert.equal(state.commands.length, commands);
  assert.deepEqual(state.releases, []);
});

for (const context of [409600, 1048576]) {
  test(`starts and verifies Seppia with the selected ${context} context`, async t => {
    const { actions, tick, memory } = await fixture(t);
    await actions.set_engine("seppia-dflash2");
    const selected = await actions.set_context(context);
    assert.equal(selected.generation.context, context);
    assert.equal(selected.message, null);
    await actions.start(null);
    await tick();
    assert.equal(memory.get("managed-rental").generation.context, context);
    assert.ok(state.commands.some(call => call[0] === "/usr/bin/python3"
      && call.includes(String(context)) && call.includes("seppia-dflash2")));
    assert.ok(state.commands.some(call => call.at(-1) === `bash /workspace/qwen4-seppia-dflash2/start-cloud.sh 8098 ${context} dflash2`));
    state.drafter = "dflash2";
    await tick();
    assert.equal(actions.status().ready, false);
    state.healthContext = context;
    await tick();
    assert.equal(actions.status().ready, true);
  });
}

for (const provider of ["teraferma", "vast"]) test(`Astra selects a 3090 and stages the SM86 manifest on ${provider}`, async t => {
  const { actions, tick, memory } = await fixture(t);
  if (provider === "vast") {
    state.vastGpu = "RTX 3090";
    await actions.set_provider(provider);
    await actions.configure_vast("vast-mock-key-1234567");
  }
  state.gpuModel = "rtx-3090";
  state.offers = [{ ...offer, gpu: state.gpuModel }];
  state.setupStage = "missing";
  await actions.set_engine("seppia-dflash2");
  await actions.set_gpu(state.gpuModel);
  await actions.start(null);
  await tick();
  assert.equal(memory.get("managed-rental").gpuModel, "rtx-3090");
  assert.ok(state.commands.some(call => call[0] === "/usr/bin/scp" && call.some(arg => arg.endsWith("/runtime-sm86.sha256"))));
  state.setupStage = "ready";
  state.healthContext = 409600;
  state.drafter = "dflash2";
  await tick(21000);
  await tick();
  assert.equal(actions.status().ready, true);
  await actions.generation({ ...actions.status().generation, adaptive: false, maxOutput: 98304 });
  assert.equal(memory.get("generation-options").adaptive, false);
  assert.equal(state.generation.maxOutput, 98304);
});

test("quotes and starts the chosen GPU, then stops a mismatched instance before setup", async t => {
  const { actions, tick, memory } = await fixture(t);
  assert.equal(actions.status().gpuModel, "rtx-4090");
  state.balance = 200;
  state.offerId = 92;
  const requested = { ...offer, id: 92, gpu: "rtx-5090", vram: 32, price: 89 };
  state.offers = [offer, requested, { ...requested, id: 91, price: 30, vram: 24 }];
  assert.equal((await actions.set_gpu("rtx-5090")).gpuModel, "rtx-5090");
  assert.equal(memory.get("gpu-model"), "rtx-5090");
  assert.match((await actions.preflight({ rebuild: true, engine: "seppia" })).problem, /RTX 4090/);
  assert.equal(state.catalogGpu.length, 0);
  const quote = await actions.preflight(null);
  assert.equal(quote.offer.id, 92);
  assert.equal(quote.offer.hourly, 99);
  assert.equal(quote.problem, null);
  await actions.start(null);
  assert.equal(state.startCount, 1);
  assert.equal(memory.get("managed-rental").gpuModel, "rtx-5090");
  assert.deepEqual(state.catalogGpu, ["rtx-5090", "rtx-5090"]);
  await tick();
  assert.equal(actions.status().phase, "stopping");
  assert.match(actions.status().message, /Параметры выданной GPU отличаются/);
  assert.deepEqual(state.releases, [{ id: 33, save: false }]);
  assert.ok(!state.commands.some(call => call[0] === "/usr/bin/scp"));
});

test("uses the selected window to launch and verify the engine, retries an unconfirmed stop", async t => {
  const { actions, tick, memory, provider, providers } = await fixture(t);
  assert.equal(provider.id, "rentgpu-freehand");
  assert.equal(provider.icon, "./icons/freehand.svg");
  assert.ok(providers.some(value => value.id === "rentgpu-opencode" && value.experimental_bridgeOptions.acpLaunchSpec.args.includes("acp")));
  assert.ok(provider.experimental_bridgeOptions.acpLaunchSpec.args.includes("http://127.0.0.1:18098/v1"));
  await actions.generation({ ...options, context: 204800 });
  assert.deepEqual((await actions.set_context(context)).generation, options);
  assert.deepEqual(memory.get("generation-options"), options);
  await actions.start(null);
  await tick();
  await tick();
  assert.equal(actions.status().phase, "loading");
  assert.ok(state.commands.some(call => call[0] === "/usr/bin/python3" && call.includes(String(context)) && call.includes("2048")));
  assert.ok(state.commands.some(call => call.at(-1) === `bash /workspace/qwen4-strata/start-cloud.sh ${context} off`));
  state.healthContext = context;
  await tick();
  assert.equal(actions.status().phase, "ready");
  assert.equal(actions.status().metrics.decode_tok_s, 200);
  assert.equal(actions.status().gpu.powerW, 190);
  assert.equal(state.accepting, true);
  assert.equal(state.startCount, 1);
  state.balance = 96;
  await tick(30_001);
  assert.equal(actions.status().balanceRub, 96);
  assert.match((await actions.set_context(131072)).message, /между арендами/);
  assert.equal(actions.status().generation.context, context);
  assert.match((await actions.generation({ ...options, dflash: true })).message, /между арендами/);
  state.rejectStop = true;
  assert.equal((await actions.stop()).phase, "stopping");
  assert.equal(state.accepting, false);
  assert.equal(memory.get("managed-rental").stopping, "manual");
  await tick();
  assert.equal(state.releases.length, 1);
  state.rejectStop = false;
  await tick(30_000);
  assert.deepEqual(state.releases, [{ id: 33, save: false }, { id: 33, save: false }]);
  let releaseBalance;
  state.balanceGate = new Promise(resolve => { releaseBalance = resolve; });
  const pendingBalance = actions.refresh_balance();
  state.providerStatus = "stopped";
  state.providerBilling = false;
  state.balance = 93;
  await tick();
  assert.equal(actions.status().phase, "off");
  assert.equal(actions.status().costRub, 5);
  assert.equal(actions.status().lastReceipt.rentalAmount, 5);
  assert.equal(actions.status().lastReceipt.trafficAmount, 2);
  assert.equal(actions.status().balanceRub, 96);
  state.balanceGate = null;
  releaseBalance();
  await pendingBalance;
  await tick();
  assert.equal(actions.status().balanceRub, 93);
  assert.equal(memory.get("managed-rental"), null);
});

test("recovers after unhealthy engine and stops only after idle time with no active generation", async t => {
  const { actions, tick } = await fixture(t);
  await actions.start(null);
  await tick();
  await tick();
  assert.equal(actions.status().phase, "ready");
  state.healthContext = 65536;
  state.setupStage = "serve-failed";
  await tick();
  await tick();
  await tick(20_001);
  assert.equal(actions.status().phase, "reconnecting");
  assert.equal(state.accepting, false);
  assert.ok(state.commands.some(call => call.at(-1) === "bash /workspace/qwen4-strata/start-cloud.sh 204800 dflash2 retry"));
  state.healthContext = 204800;
  state.active = 1;
  await tick(600_001);
  assert.equal(actions.status().phase, "ready");
  assert.equal(state.releases.length, 0);
  state.active = 0;
  state.lastActivity = state.now;
  await tick(600_001);
  assert.deepEqual(state.releases, [{ id: 33, save: false }]);
  assert.equal(actions.status().phase, "stopping");
});

test("Rosetta has a separate launch, download estimate, readiness and generation defaults", async t => {
  const { actions, tick, memory } = await fixture(t);
  await actions.set_engine("seppia-dflash2");
  const saved = { ...actions.status().generation, maxOutput: 98304, reasoningBudget: 65536, reasoningEffort: "xhigh" };
  await actions.generation(saved);
  const original = memory.get("generation-options");
  const ros = await actions.set_engine("rosetta");
  assert.equal(ros.agentLimit, 1);
  assert.deepEqual(ros.generation, { context: 32768, maxOutput: 8192, temperature: 0, dflash: false });
  assert.equal((await actions.preflight(null)).offer.downloadGb, 20.731851794);
  await actions.set_context(409600);
  await actions.generation(saved);
  await actions.set_agent_limit(2);
  assert.deepEqual(memory.get("generation-options"), original);
  const restored = await actions.set_engine("seppia-dflash2");
  assert.deepEqual(restored.generation, saved);
  assert.equal(restored.agentLimit, 3);
  await actions.set_engine("rosetta");
  state.setupStage = "missing";
  await actions.start(null);
  await tick();
  assert.ok(state.commands.some(c => c[0] === "/usr/bin/scp" && c.at(-1).endsWith(":/workspace/rosetta-q5-b13171/")));
  state.setupStage = "preparing 9953218128";
  await tick(20_001);
  assert.equal(actions.status().download, 0.5);
  state.setupStage = "ready";
  state.rosetta = "wrong-model";
  await tick(20_001);
  assert.ok(state.commands.some(c => c.at(-1) === "bash /workspace/rosetta-q5-b13171/start-cloud.sh 8098 32768 off"));
  await tick();
  assert.equal(actions.status().ready, false);
  state.rosetta = "rosetta-inkling2-mini-q5-k-m";
  await tick();
  assert.equal(actions.status().ready, false);
  state.healthContext = 32768;
  await tick();
  assert.equal(actions.status().ready, true);
  await tick(601_000);
  assert.deepEqual(state.releases, [{ id: 33, save: false }]);
});
