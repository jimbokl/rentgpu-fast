import assert from "node:assert/strict";
import { mock, test } from "node:test";

let state;
const execFile = () => { throw new Error("Use the mock promises implementation"); };
execFile[Symbol.for("nodejs.util.promisify.custom")] = async (command, args) => {
  state.commands.push([command, ...args]);
  const remote = args.at(-1);
  return { stdout: remote.includes("setup.failed") ? state.setupStage : remote.startsWith("nvidia-smi") ? "190, 12345, 24564, 87, 54\n" : "", stderr: "" };
};
mock.module("node:child_process", { namedExports: { execFile, spawn: () => ({ on() {}, unref() {}, kill() {} }) } });
mock.module("node:fs/promises", { namedExports: { access: async () => {} } });
mock.module("node:timers/promises", { namedExports: { setTimeout: (_ms, _value, { signal }) => new Promise(resolve => {
  state.wake = resolve;
  signal.addEventListener("abort", resolve, { once: true });
}) } });
mock.module(new URL("../model-proxy.ts", import.meta.url), {
  namedExports: { modelPort: 18098, tunnelPort: 18198, modelProxy: () => ({
    listen: async () => {}, close() {}, allow(value) { state.accepting = value; }, setUnavailable() {},
    setGeneration(value) { state.generation = value; }, setInference(value) { state.inference = value; }, inference() { return state.inference; },
    arm() { state.lastActivity ??= Date.now(); }, reset() { state.lastActivity = null; },
    activity() { return { active: state.active, lastActivity: state.lastActivity }; },
  }) },
});

const { default: plugin } = await import("../server.ts");
const context = 65536;
const options = { context, maxOutput: 2048, temperature: 0.3, dflash: false };
const empty = { requests: 0, failed: 0, reported: 0, inputTokens: 0, outputTokens: 0, lastUsage: null };
const offer = { id: 71, gpu: "rtx-4090", num_gpus: 1, vram: 24, verified: true, reliability: 0.99,
  disk: 90, cuda: "12.8", price: 37, disk_rub: 0.5, net_down: 1500, traffic_rub: 0.5 };

async function fixture(t) {
  state = { now: Date.now(), commands: [], active: 0, lastActivity: null, accepting: false, healthContext: 204800, inference: empty,
    providerStatus: "running", providerBilling: true, releases: [], startCount: 0, created: false, rejectStop: false,
    offers: [{ ...offer }], balance: 100, accountStatus: 200, balanceGate: null, requests: [], catalogGpu: [],
    gpuModel: "rtx-4090", offerId: 71, setupStage: "ready" };
  t.mock.method(Date, "now", () => state.now);
  const memory = new Map();
  let release;
  let service;
  let actions;
  const providers = [];
  const instance = () => ({ id: 33, status: state.providerStatus, billing: state.providerBilling,
    gpu: state.gpuModel, gpu_count: 1, template: "pytorch", workspace_ready: true,
    specs: { net_down_mbps: 1470 }, access: { ssh: { host: "teraferma.io", user: "root", port: 2222 } },
    cost_rub: 5, traffic_rub: 2,
  });

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.host === "127.0.0.1:18198") {
      if (url.pathname === "/health") return Response.json({ loaded: true, max_context: state.healthContext, model: "qwen4-35b-a3b-abliterated-q3-strata-1m" });
      assert.equal(url.pathname, "/metrics");
      return Response.json({ requests: [{ decode_ms: 500, engine_generated: 101, first_engine_token_s: 0.13 }] });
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
    settings: { define: () => ({ get: async () => ({ apiToken: "tf_live_mock_abcdefghijkl" }), onChange() {} }) },
    storage: { kv: { get: async key => memory.get(key), set: async (key, value) => memory.set(key, value), delete: async key => memory.delete(key) } },
    rpc: { register(_contract, handlers) { actions = handlers; } }, cli: { register() {} },
    background: { service(_name, handlers) { service = handlers; } }, onDispose(handler) { release = handler; },
  });
  const controller = new AbortController();
  const processing = service.start(controller.signal);
  t.after(async () => { controller.abort(); await processing; await release(); });

  const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
  await flush();
  const tick = async (ms = 3500) => { state.now += ms; state.wake(); await flush(); };
  return { actions, tick, memory, provider: providers[0], providers };
}

test("quotes disk and transfer without renting, then checks live prices and balance again on start", async t => {
  const { actions, memory } = await fixture(t);
  state.requests.length = 0;
  state.balance = 62;
  state.offers.push({ ...offer, id: 72, price: 10, traffic_rub: null }, { ...offer, id: 73, price: 10, disk_rub: null });
  const estimate = await actions.preflight(null);
  const downloadGb = 31.671330184;
  assert.deepEqual(estimate.offer, { id: 71, hourlyRub: 47, diskHourlyRub: 10, networkMbps: 1500,
    trafficRate: 0.5, downloadGb, downloadRub: downloadGb * 0.5, firstHourRub: 47 + downloadGb * 0.5, checkedAt: state.now });
  assert.match(estimate.problem, /63 ₽/);
  assert.deepEqual(state.requests, [["GET", "/api/instances"], ["GET", "/api/offers"], ["GET", "/api/account"]]);
  assert.equal(state.commands.length, 0);
  assert.ok(!memory.has("managed-rental"));
  assert.match((await actions.start(null)).message, /63 ₽/);
  assert.equal(state.startCount, 0);
  state.offers[0].traffic_rub = 0;
  const updated = await actions.preflight(null);
  assert.equal(updated.offer.downloadRub, 0);
  assert.equal(updated.offer.firstHourRub, 47);
  assert.equal(updated.problem, null);
  state.offers[0].traffic_rub = 0.5;
  assert.match((await actions.start(null)).message, /63 ₽/);
  assert.equal(state.startCount, 0);
  state.balance = 100;
  await actions.start(null);
  assert.equal(state.startCount, 1);
  assert.equal(memory.get("managed-rental").offerId, updated.offer.id);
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
  assert.match((await actions.preflight(seppia)).problem, /1M выберите Strata/);
  assert.match((await actions.start(seppia)).message, /1M выберите Strata/);
  assert.match((await actions.attach({ id: 33, minMbps: 1000, engine: "seppia" })).message, /1M выберите Strata/);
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
  assert.equal(quote.offer.hourlyRub, 99);
  assert.equal(quote.problem, null);
  await actions.start(null);
  assert.equal(state.startCount, 1);
  assert.equal(memory.get("managed-rental").gpuModel, "rtx-5090");
  assert.deepEqual(state.catalogGpu, ["rtx-5090", "rtx-5090"]);
  await tick();
  assert.equal(actions.status().phase, "stopping");
  assert.match(actions.status().message, /другую модель GPU/);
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
