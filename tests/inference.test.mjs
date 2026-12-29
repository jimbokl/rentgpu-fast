import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { generationSchema } from "../generation.ts";
import { emptyInference, readGpu, usageReader } from "../inference.ts";
import { modelProxy } from "../model-proxy.ts";
import { pendingCommand } from "../thread-activity.ts";

test("applies the selected limits, relays SSE and counts each request once", async t => {
  const received = [];
  const upstream = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    received.push({ body: text ? JSON.parse(text) : null, auth: req.headers.authorization });
    if (req.url === "/v1/models") return res.end("{}");
    if (received.length === 2) { res.statusCode = 429; return res.end("{}"); }
    if (received.length === 3) {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ usage: { prompt_tokens: 19, completion_tokens: 3 } }));
    }
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.write('data: {"choices":[{"delta":{"content":"ответ"}}]}\n\n');
    res.write('data: {"usage":{"prompt_tokens":12,');
    setImmediate(() => res.end('"completion_tokens":4}}\n\ndata: [DONE]\n\n'));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const port = await proxy.listen();
  proxy.setGeneration({ context: 65536, maxOutput: 2048, temperature: 0.3, dflash: false });
  proxy.allow(true);
  const base = `http://127.0.0.1:${port}`;

  const chat = body => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { Authorization: "local-test" }, body: JSON.stringify(body) });
  const response = await chat({ stream: true, max_tokens: 10000 });
  assert.match(await response.text(), /ответ.*\n[\s\S]*\[DONE\]/);
  const firstSuccessAt = proxy.inference().firstSuccessAt;
  assert.ok(firstSuccessAt > 0);
  assert.deepEqual(received[0], { body: { stream: true, max_tokens: 2048, temperature: 0.3, stream_options: { include_usage: true } }, auth: undefined });
  const failure = await chat({ temperature: 0, stream: true, max_completion_tokens: 512, stream_options: { include_usage: false } });
  assert.equal(failure.status, 429);
  await failure.text();
  assert.deepEqual(received[1].body, { temperature: 0, stream: true, max_completion_tokens: 512, stream_options: { include_usage: false } });
  await (await chat({ messages: [] })).text();
  assert.equal(received[2].body.max_tokens, 2048);
  const lastActivity = proxy.activity().lastActivity;
  await (await fetch(`${base}/v1/models`)).text();
  assert.deepEqual(proxy.activity(), { active: 0, queued: 0, streaming: 0, paused: 0, oldestRequestAt: null, lastActivity });
  assert.deepEqual(proxy.inference(), { requests: 3, failed: 1, reported: 2, inputTokens: 31, outputTokens: 7, lastUsage: { inputTokens: 19, outputTokens: 3 }, firstSuccessAt });
  proxy.setInference(emptyInference);
  assert.equal(proxy.inference().requests, 0);
});

test("retries one reset before response headers without duplicating Pi usage", async t => {
  const bodies = [];
  const upstream = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    bodies.push(text);
    if (bodies.length === 1) {
      req.socket.destroy();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ usage: { prompt_tokens: 7, completion_tokens: 3 } }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const port = await proxy.listen();
  proxy.allow(true, "seppia-dflash2");
  const response = await fetch(`http://127.0.0.1:${port}/seppia-dflash2/v1/chat/completions`, {
    method: "POST", body: JSON.stringify({ messages: [] }),
  });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(proxy.inference().requests, 1);
  assert.equal(proxy.inference().failed, 0);
  assert.equal(proxy.inference().outputTokens, 3);
});

test("tracks a model request before and during output, ignoring SSE heartbeats and role markers", async t => {
  let upstreamResponse;
  const upstream = createServer((req, res) => {
    req.resume();
    upstreamResponse = res;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(': heartbeat\n\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const base = `http://127.0.0.1:${await proxy.listen()}/v1/chat/completions`;
  proxy.allow(true, "seppia-dflash2");
  const response = await fetch(base, { method: "POST", body: JSON.stringify({ stream: true }) });
  const stream = response.body.getReader();
  await stream.read();
  assert.equal(proxy.activity().active, 1);
  assert.equal(proxy.activity().streaming, 0);
  assert.ok(proxy.activity().oldestRequestAt > 0);
  assert.equal(proxy.inference().requests, 0);

  upstreamResponse.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"bash"}}]}}]}\n\n');
  await stream.read();
  assert.equal(proxy.activity().streaming, 1);
  assert.equal(proxy.inference().requests, 0);

  upstreamResponse.end('data: {"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  while (!(await stream.read()).done) {}
  assert.equal(proxy.activity().active, 0);
  assert.equal(proxy.activity().streaming, 0);
  assert.equal(proxy.inference().outputTokens, 2);
});

test("queues agents in order and applies a new limit without interrupting responses", async t => {
  const received = new Map();
  const upstream = createServer((request, response) => {
    request.resume();
    received.set(request.url.split("=")[1], response);
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const port = await proxy.listen();
  proxy.allow(true, "seppia-dflash2");
  proxy.setAgentLimit(1);
  const send = (id, signal) => fetch(`http://127.0.0.1:${port}/v1/chat/completions?case=${id}`, {
    method: "POST", body: JSON.stringify({ messages: [] }), signal,
  });
  const until = async predicate => {
    const deadline = Date.now() + 2000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(predicate(), "Expected the request queue to advance");
  };
  const done = async (id, pending) => {
    received.get(id).end("{}");
    const response = await pending;
    assert.equal(response.status, 200);
    await response.text();
  };

  const first = send("first");
  await until(() => received.has("first"));
  const cancellation = new AbortController();
  const cancelled = assert.rejects(send("cancelled", cancellation.signal), { name: "AbortError" });
  await until(() => proxy.activity().queued === 1);
  const next = send("next");
  await until(() => proxy.activity().queued === 2);
  const last = send("last");
  await until(() => proxy.activity().queued === 3);
  assert.equal(proxy.activity().active, 4);
  assert.deepEqual([...received.keys()], ["first"]);
  cancellation.abort();
  await cancelled;
  await until(() => proxy.activity().queued === 2);

  proxy.setAgentLimit(2);
  await until(() => received.has("next"));
  proxy.setAgentLimit(1);
  await done("first", first);
  await until(() => proxy.activity().active === 2);
  assert.equal(proxy.activity().queued, 1);
  assert.deepEqual([...received.keys()], ["first", "next"]);
  await done("next", next);
  await until(() => received.has("last"));

  const pendingStop = send("pending-stop");
  await until(() => proxy.activity().queued === 1);
  proxy.allow(false);
  assert.equal((await pendingStop).status, 503);
  await done("last", last);
  assert.deepEqual([...received.keys()], ["first", "next", "last"]);
  assert.equal(proxy.activity().active, 0);
});

test("reports the open command and sleep timer for this chat", () => {
  const createdAt = 1234567;
  const item = { id: "command-1", type: "commandExecution", command: "sleep 480; tail ios-download.log" };
  const started = { type: "item/started", createdAt, data: { item } };
  const completed = { ...started, type: "item/completed" };
  assert.deepEqual(pendingCommand([started]), { startedAt: createdAt, waitUntil: createdAt + 480_000 });
  assert.equal(pendingCommand([completed, started]), null);
  assert.equal(pendingCommand([{ type: "turn/completed" }, started]), null);
});

test("routes the dedicated Pi endpoint only while the matching profile is ready", async t => {
  const received = [];
  const upstream = createServer((req, res) => {
    received.push(req.url);
    req.resume();
    req.once("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const base = `http://127.0.0.1:${await proxy.listen()}/seppia-dflash2/v1`;
  proxy.allow(true, "strata");
  assert.equal((await fetch(`${base}/models`)).status, 409);
  assert.deepEqual(received, []);
  proxy.allow(true, "seppia-dflash2");
  assert.equal((await fetch(`${base}/models`)).status, 200);
  const response = await fetch(`${base}/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [] }) });
  assert.equal(response.status, 200);
  await response.json();
  assert.deepEqual(received, ["/v1/models", "/v1/chat/completions"]);
  assert.equal(proxy.inference().requests, 1);
});

test("continues after unchanged Seppia tool results and asks for a useful handoff only if the loop persists", async t => {
  const received = [];
  const upstream = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    received.push(JSON.parse(text));
    res.end("{}");
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const base = `http://127.0.0.1:${await proxy.listen()}/v1/chat/completions`;
  proxy.allow(true, "seppia-dflash2");
  const tools = [{ type: "function", function: { name: "bash" } }];
  const history = (rounds, commandNames = ["status"]) => [
    { role: "user", content: "Finish the build." },
    ...Array.from({ length: rounds }, (_, round) => {
      const calls = commandNames.map((command, index) => ({
        id: `call_${round}_${index}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) },
      }));
      return [{ role: "assistant", tool_calls: calls }, ...calls.map(call => ({
        role: "tool", tool_call_id: call.id, content: "Running",
      }))];
    }).flat(),
  ];
  const ask = async (messages, tool_choice = "auto") => {
    const response = await fetch(base, { method: "POST", body: JSON.stringify({ messages, tools, tool_choice }) });
    assert.equal(response.status, 200);
    await response.text();
    return received.at(-1);
  };
  const stalled = history(4, ["status", "logs"]);
  const continuation = await ask(stalled);
  assert.equal(continuation.tool_choice, "auto");
  assert.deepEqual(continuation.tools, tools);
  assert.deepEqual(continuation.messages.slice(0, -1), stalled.slice(0, -1));
  assert.equal(continuation.messages.at(-1).tool_call_id, stalled.at(-1).tool_call_id);
  assert.match(continuation.messages.at(-1).content, /^Running[\s\S]*Continue the original task/);
  const progress = history(4);
  progress.at(-1).content = "Finished";
  assert.deepEqual((await ask(progress)).messages, progress);
  assert.deepEqual((await ask(stalled, "required")).messages, stalled);
  assert.deepEqual((await ask(history(1, ["status", "status", "status", "status"]))).messages,
    history(1, ["status", "status", "status", "status"]));
  const persistent = await ask(history(8));
  assert.equal(persistent.tool_choice, "auto");
  assert.deepEqual(persistent.tools, tools);
  assert.match(persistent.messages.at(-1).content, /materially different tool action/);
  const marked = (label, turns = 8) => history(turns).flatMap((item, index) =>
    item.role === "tool" ? [item, label(index / 2)] : [item]);
  const marker = step => ({ role: "user", name: "rengine_progress", content: JSON.stringify({ turn: "t1", step }) });
  const repeated = marked(marker);
  const continued = await ask(repeated);
  assert.equal(continued.tool_choice, "auto");
  assert.deepEqual(continued.tools, tools);
  assert.deepEqual(continued.messages.at(-1), repeated.at(-1));
  assert.equal((await ask(repeated.slice(0, -1))).tool_choice, "auto");
  assert.deepEqual((await ask(repeated, "required")).messages, repeated);
  const counters = marked(step => ({ role: "user", content: "Step: " + step }));
  const hinted = await ask(counters);
  assert.equal(hinted.tool_choice, "auto");
  assert.match(hinted.messages.at(-2).content, /Continue the original task/);
  for (const boundary of [
    { role: "user", content: "Check job 42" },
    { ...marker(4), content: '{"turn":"other","step":4}' },
    marker(10),
    { ...marker(4), content: "{" },
  ]) {
    const changed = marked(n => n === 5 ? boundary : marker(n));
    assert.deepEqual((await ask(changed)).messages, changed);
  }
  const longer = history(4, ["one", "two", "three", "four"]);
  assert.match((await ask(longer)).messages.at(-1).content, /Continue the original task/);
});

test("parses split UTF-8 SSE events and tracks GPU energy only between observed samples", () => {
  const reader = usageReader(true);
  const encoded = Buffer.from('data: {"error":{"message":"сбой"}}\r\n\r\ndata: {"usage":\r\ndata: {"prompt_tokens":24,"completion_tokens":8}}\r\n\r\n');
  for (const byte of encoded) reader.write(Buffer.from([byte]));
  assert.deepEqual(reader.finish(), { failed: true, usage: { inputTokens: 24, outputTokens: 8 } });
  const first = readGpu("120.0, 9320, 24564, 62, 55", null, 1000);
  const later = readGpu("240, 9330, 24564, 94, 58", first, 11000);
  assert.equal(later.energyWh, 0.5);
  assert.equal(later.coveredSeconds, 10);
  const gap = readGpu("500, 9300, N/A, 92, 63", later, 50000);
  assert.equal(gap.energyWh, 0.5);
  assert.equal(gap.totalMiB, null);
  assert.equal(readGpu("unexpected output", null, 11000), null);
  assert.equal(generationSchema.safeParse({ context: 32768, maxOutput: 32768, temperature: null, dflash: true }).success, false);
});

test("Rosetta isolates the Pi route and sends only the text profile to llama.cpp", async t => {
  const { rosettaGeneration, rosettaModelId } = await import("../generation.ts");
  const received = [];
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    received.push([req.url, JSON.parse(raw)]);
    res.end(JSON.stringify({ usage: { prompt_tokens: 44, completion_tokens: 31 },
      timings: { predicted_n: 31, predicted_per_second: 121.38, prompt_ms: 145, cache_n: 11 } }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const base = `http://127.0.0.1:${await proxy.listen()}`;
  const send = async prefix => fetch(base + prefix + "/v1/chat/completions", { method: "POST",
    body: JSON.stringify({ model: rosettaModelId, messages: [{ role: "user", content: "max(1,2)" }],
      tools: [{ type: "function", function: { name: "edit" } }], thinking_budget_tokens: 65536, max_tokens: 98304 }) });
  proxy.allow(true, "seppia-dflash2");
  assert.equal((await send("/rosetta")).status, 409);
  proxy.setGeneration(rosettaGeneration);
  proxy.allow(true, "rosetta");
  assert.equal((await send("")).status, 409);
  assert.equal((await send("/seppia-dflash2")).status, 409);
  assert.equal((await fetch(base + "/rosetta/props")).status, 404);
  await (await send("/rosetta")).text();
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], ["/v1/chat/completions", {
    model: rosettaModelId, messages: [{ role: "user", content: "max(1,2)" }], temperature: 0,
    max_tokens: 8192, chat_template_kwargs: { reasoning_effort: 0.95 },
  }]);
  assert.equal(proxy.inference().outputTokens, 31);
  assert.deepEqual(proxy.llamaMetrics(), { ttft_s: undefined, decode_tok_s: 121.38, prefill_s: 0.145, generated_tokens: 31, prompt_tokens: 44, reused_tokens: 11 });
  proxy.setInference(emptyInference);
  assert.equal(proxy.llamaMetrics(), null);
});
