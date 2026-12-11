import assert from "node:assert/strict";
import { mock, test } from "node:test";

let state;
const execFile = () => { throw new Error("Use the mock promises implementation"); };
execFile[Symbol.for("nodejs.util.promisify.custom")] = async (command, args) => {
  state.commands.push([command, ...args]);
  const remote = args.at(-1);
  return { stdout: remote.includes("setup.failed") ? "ready" : remote.startsWith("nvidia-smi") ? "190, 12345, 24564, 87, 54\n" : "", stderr: "" };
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

async function fixture(t) {
  state = { now: Date.now(), commands: [], active: 0, lastActivity: null, accepting: false, healthContext: 204800, inference: empty,
    providerStatus: "running", providerBilling: true, releases: [], startCount: 0, created: false, rejectStop: false };
  t.mock.method(Date, "now", () => state.now);
  const memory = new Map();
  let release;
  let service;
  let actions;
  let provider;
  const instance = () => ({ id: 33, status: state.providerStatus, billing: state.providerBilling,
    gpu: "rtx-4090", gpu_count: 1, template: "pytorch", workspace_ready: true,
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
    switch (url.pathname) {
      case "/api/account": return Response.json({ verified: true, ssh_key_set: true, balance_rub: 100 });
      case "/api/offers": return Response.json({ offers: [{ id: 71, gpu: "rtx-4090", num_gpus: 1, vram: 24, verified: true, reliability: 0.99,
        disk: 90, cuda: "12.8", price: 37, disk_rub: 0.5, net_down: 1500, traffic_rub: 0.5 }] });
      case "/api/instances":
        if (init?.method !== "POST") return Response.json({ instances: state.created ? [instance()] : [] });
        assert.deepEqual(JSON.parse(init.body), { offer_id: 71, template: "pytorch", disk: 80, ws_restore: false });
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

  await plugin({ providers: { register(value) { provider = value; } },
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
  return { actions, tick, memory, provider };
}

test("uses the selected window to launch and verify the engine, retries an unconfirmed stop", async t => {
  const { actions, tick, memory, provider } = await fixture(t);
  assert.equal(provider.id, "rentgpu-freehand");
  assert.ok(provider.experimental_bridgeOptions.acpLaunchSpec.args.includes("http://127.0.0.1:18098/v1"));
  assert.deepEqual((await actions.generation(options)).generation, options);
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
  state.providerStatus = "stopped";
  state.providerBilling = false;
  await tick();
  assert.equal(actions.status().phase, "off");
  assert.equal(actions.status().costRub, 5);
  assert.equal(memory.get("managed-rental"), null);
});

test("recovers after unhealthy engine and stops only after idle time with no active generation", async t => {
  const { actions, tick } = await fixture(t);
  await actions.start(null);
  await tick();
  await tick();
  assert.equal(actions.status().phase, "ready");
  state.healthContext = 65536;
  await tick();
  await tick();
  await tick();
  assert.equal(actions.status().phase, "reconnecting");
  assert.equal(state.accepting, false);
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
