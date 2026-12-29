import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { readHostMemory } from "../inference.ts";
import { modelProxy } from "../model-proxy.ts";

async function setup(t, respond, idleMs) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push(raw);
    respond(res, calls.length);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, server.address().port, idleMs);
  t.after(() => { proxy.close(); server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${await proxy.listen()}/v1/chat/completions`;
  proxy.allow(true, "seppia-dflash2");
  const send = (stream = false, signal) => fetch(url, { method: "POST", signal,
    body: JSON.stringify({ stream, messages: [{ role: "user", content: "test" }] }) });
  return { proxy, calls, send };
}

async function until(test) {
  for (let i = 0; i < 300 && !test(); i++) await sleep(5);
  assert.ok(test(), "expected proxy state");
}

function reject(res, status, error, delay = "1") {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (status === 503) res.setHeader("Retry-After", delay);
  res.end(JSON.stringify({ error }));
}
const busy = { message: "server busy: request queue is full", type: "server_busy", code: 503 };

test("missing telemetry is not a low-memory sample", () => {
  for (const text of ["", "190, 0, 0, 0, 0\n", "available_mib=NaN", "available_mib=-2", "available_mib=5 foo"]) {
    assert.equal(readHostMemory(text), undefined);
  }
  assert.equal(readHostMemory("190, 0, 0, 0, 0\navailable_mib=0\n"), 0);
});

test("RAM admission preserves active streams, FIFO and the user's limit through recovery", async t => {
  const pending = [];
  const { proxy, send } = await setup(t, res => pending.push(res));
  proxy.setAgentLimit(2);
  const a = send();
  await until(() => pending.length === 1);
  proxy.sampleMemory(1500);
  assert.equal(proxy.activity().memoryMode, "serial");
  const b = send();
  await until(() => proxy.activity().queued === 1);
  proxy.sampleMemory(512);
  pending[0].end("{}");
  await (await a).text();
  const c = send();
  await until(() => proxy.activity().queued === 2);
  assert.equal(proxy.activity().memoryMode, "pause");
  assert.equal(pending.length, 1);
  proxy.sampleMemory(2500);
  await until(() => pending.length === 2);
  assert.equal(proxy.activity().queued, 1);
  assert.equal(proxy.activity().memoryMode, "serial");
  proxy.sampleMemory(3072);
  await until(() => pending.length === 3);
  assert.equal(proxy.activity().memoryMode, "normal");
  pending[1].end("b");
  pending[2].end("c");
  assert.equal(await (await b).text(), "b");
  assert.equal(await (await c).text(), "c");
  proxy.allow(false);
  assert.equal(proxy.activity().availableMiB, undefined);
  proxy.allow(true, "strata");
  proxy.sampleMemory(0);
  assert.equal(proxy.activity().memoryMode, undefined);
});

test("a stale sample cannot wedge the queue and repeated critical samples cannot extend the wait", async t => {
  const { proxy, send, calls } = await setup(t, res => res.end("{}"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  proxy.sampleMemory(0);
  const a = send();
  await until(() => proxy.activity().queued === 1);
  t.mock.timers.tick(25001);
  assert.equal((await a).status, 200);
  proxy.sampleMemory(50);
  const b = send();
  await until(() => proxy.activity().queued === 1);
  t.mock.timers.tick(16000);
  proxy.sampleMemory(5);
  t.mock.timers.tick(9001);
  const result = await b;
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("retry-after"), "8");
  assert.equal((await result.json()).error.code, "memory_pressure");
  assert.equal(calls.length, 1);
  assert.equal(proxy.activity().active, 0);
  assert.equal(proxy.inference().failed, 1);
});

test("Seppia queue rejection is retried once before SSE with unchanged body and single accounting", async t => {
  const { proxy, send, calls } = await setup(t, (res, n) => {
    if (n === 1) return reject(res, 503, busy);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  });
  const result = await send(true);
  assert.equal(result.status, 200);
  assert.match(await result.text(), /DONE/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.equal(proxy.inference().requests, 1);
  assert.equal(proxy.inference().outputTokens, 2);
  assert.equal(proxy.inference().failed, 0);
});

test("no retries on CUDA loss, other diagnostics, excessive wait or an unrelated profile", async t => {
  const fault = { ...busy, message: "GPU context lost; server unavailable" };
  const { proxy, send, calls } = await setup(t, (res, n) =>
    reject(res, 503, n === 1 ? fault : busy, n === 2 ? "20" : "1"));
  assert.deepEqual((await (await send()).json()).error, fault);
  assert.equal((await send()).headers.get("retry-after"), "20");
  proxy.allow(true, "strata");
  assert.equal((await send()).status, 503);
  assert.equal(calls.length, 3);
});

test("repeated 503 stops after one retry and a rental switch never replays old input", async t => {
  const { proxy, send, calls } = await setup(t, res => reject(res, 503, busy));
  const first = await send();
  assert.equal(first.status, 503);
  assert.deepEqual((await first.json()).error, busy);
  assert.equal(calls.length, 2);
  assert.equal(proxy.inference().failed, 1);
  const next = send();
  await until(() => calls.length === 3);
  proxy.allow(false);
  proxy.allow(true, "seppia-dflash2");
  assert.equal((await next).status, 503);
  assert.equal(calls.length, 3);
  assert.equal(proxy.activity().active, 0);
});

test("a real context overflow is machine-readable, other input errors pass through unchanged", async t => {
  const prompt = { param: "messages", message: "prompt has 409600 tokens; the model context is 409600" };
  const unsupported = { param: "messages", message: "vision is disabled" };
  const { send, calls } = await setup(t, (res, n) => reject(res, 400, n === 1 ? prompt : unsupported));
  const first = await send();
  assert.equal(first.status, 400);
  const { error } = await first.json();
  assert.equal(error.code, "context_length_exceeded");
  assert.match(error.message, /maximum context length is 409600/);
  assert.deepEqual((await (await send()).json()).error, unsupported);
  assert.equal(calls.length, 2);
});

test("SSE watchdog frees an unresponsive slot, accepts heartbeats and never replays partial output", async t => {
  const { proxy, send, calls } = await setup(t, (res, n) => {
    if (n === 1) return;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    if (n === 2) return;
    const timer = setInterval(() => res.write(": keep-alive\n\n"), 30);
    setTimeout(() => { clearInterval(timer); res.end("data: [DONE]\n\n"); }, 350);
  }, 180);
  assert.equal((await send(true)).status, 504);
  const partial = await send(true);
  await assert.rejects(partial.text());
  await until(() => proxy.activity().active === 0);
  assert.match(await (await send(true)).text(), /DONE/);
  assert.equal(calls.length, 3);
  assert.equal(proxy.inference().failed, 2);
});
