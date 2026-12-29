import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { modelProxy } from "../model-proxy.ts";
import { bindGateway, selectKv } from "../REngine/qwen/local-gateway.mjs";

test("local upgrade waits for the old listener to release its port", {timeout: 5000}, async t => {
  const old = createServer();
  old.listen(0, "127.0.0.1");
  await once(old, "listening");
  const port = old.address().port;
  const pending = bindGateway(port, 1);
  await sleep(100);
  assert.equal(old.listening, true);
  old.close();
  const proxy = await pending;
  t.after(() => proxy.close());
  const response = await fetch("http://127.0.0.1:" + port + "/health");
  assert.equal(response.status, 503);
  assert.match((await response.json()).error.message, /запускает Qwen/);
});

test("local Seal42 launcher changes only allocation for low VRAM", () => {
  const args = ["serve", "--quant", "kv=seal42,draft=int8", "--no-kv-grow", "--ctx", "409600"];
  for (const free of [undefined, NaN, -1, 22528, 24564]) assert.equal(selectKv(args, free), args);
  assert.deepEqual(selectKv(args, 22527), [...args.slice(0, 3), "--kv-grow", "on", "--ctx", "409600"]);
  assert.deepEqual(selectKv(["--kv-grow", "on"], 20000), ["--kv-grow", "on"]);
});

test("Windows Pi and isolated clients keep their own budgets, payload bytes and overflow counts", async t => {
  const raw = '{ "messages": [{"role":"user","content":"hello"}], "max_tokens": 98304, "thinking_budget_tokens":65536, "seed":9007199254740993 }';
  const upstream = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.url === "/health") return res.end('{"loaded":true}');
    if (text === "{}") {
      res.statusCode = 400;
      res.setHeader("Content-Type","application/json");
      return res.end(JSON.stringify({ error: { param: "messages", message: "prompt has 410000 tokens; the model context is 409600" } }));
    }
    res.end(text);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const proxy = modelProxy(0, upstream.address().port, 120000, "local");
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const url = "http://127.0.0.1:" + await proxy.listen();
  proxy.allow(true, "seppia");
  for (const path of ["/v1/chat/completions", "/v1/responses", "/v1/messages"]) {
    const reply = await fetch(url + path, { method: "POST", body: raw });
    assert.equal(await reply.text(), raw);
  }
  proxy.sampleMemory(512);
  const pending = fetch(url + "/v1/responses", { method: "POST", body: "{}" });
  for (let i=0; i<100 && !proxy.activity().queued; i++) await sleep(5);
  const health = await fetch(url + "/health");
  assert.equal(health.headers.get("x-rengine-queued"), "1");
  assert.equal(health.headers.get("x-rengine-memory"), "pause");
  assert.equal((await health.json()).loaded, true);
  proxy.sampleMemory(4096);
  const {error} = await (await pending).json();
  assert.equal(error.code, "context_length_exceeded");
  assert.equal(error.message, "prompt has 410000 tokens; the model context is 409600");
});

test("local Pi sends the original ABC history to the native loop guard exactly once per request", async t => {
  const received = [];
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    received.push(raw);
    res.end("{}");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const proxy = modelProxy(0, upstream.address().port, 120000, "local");
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const url = "http://127.0.0.1:" + await proxy.listen() + "/v1/chat/completions";
  proxy.allow(true, "seppia");
  const messages = [{role:"user", content:"Review results."}];
  const tools = [{type:"function", function:{name:"read"}}];
  for (let i = 0; i < 27; i++) {
    const id = "call_" + i, path = "ABC"[i % 3];
    messages.push({role:"assistant", tool_calls:[{id, type:"function",
      function:{name:"read", arguments:JSON.stringify({path})}}]},
      {role:"tool", tool_call_id:id, content:"unchanged " + path});
    const raw = JSON.stringify({messages, tools, thinking_budget_tokens:8192, stream:true}, null, 1);
    const res = await fetch(url, {method:"POST", body:raw});
    await res.text();
    assert.equal(res.status, 200);
    assert.equal(received.length, i + 1);
    assert.equal(received[i], raw);
  }
});

test("Linux gateway forwards a stream, propagates exit 86 and shuts its child down on SIGTERM",
  { skip: process.platform !== "linux", timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(),"rengine-fake-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const fake = join(dir,"fake-seppia");
  await writeFile(fake, '#!/usr/bin/env node\n' + String.raw`
import {createServer} from "node:http";
const port = Number(process.argv[process.argv.indexOf("--port")+1]);
createServer((req,res) => {
  if(req.url === "/health") return res.end(JSON.stringify({loaded:true,model:"fixture",max_context:409600}));
  if(req.url === "/fault") return process.exit(86);
  req.resume();
  res.writeHead(200, {"Content-Type":"text/event-stream"});
  res.end('data: {"choices":[{"delta":{"content":"yes"}}]}\n\ndata: [DONE]\n\n');
}).listen(port,"127.0.0.1");
`,{mode:0o700});
  const entry = fileURLToPath(new URL("../REngine/qwen/local-gateway.mjs",import.meta.url));
  for (const fail of [true,false]) {
    const probe = createServer();
    probe.listen(0,"127.0.0.1");
    await once(probe,"listening");
    const port = probe.address().port;
    probe.close();
    const child = spawn(process.execPath,[entry, fake, "serve", "--host","127.0.0.1", "--port",String(port), "--model-id","fixture","--ctx","409600"],{stdio:"inherit"});
    const exited = once(child,"exit");
    const url = "http://127.0.0.1:"+port;
    try {
      let ready = false;
      for(let i=0; i<100 && child.exitCode==null; i++) {
        const res = await fetch(url+"/health").catch(()=>null);
        if(res?.ok && (await res.json()).loaded) {ready = true; break;}
        await sleep(40);
      }
      assert.equal(ready,true);
      const reply = await fetch(url+"/v1/chat/completions",{method:"POST",body:'{"stream":true}'});
      assert.match(await reply.text(),/yes/);
      if(fail) await fetch(url+"/fault").catch(()=>{});
      else child.kill("SIGTERM");
      assert.equal((await exited)[0],fail ? 86 : 143);
    } finally { if(child.exitCode===null) child.kill("SIGTERM"); }
  }
});
