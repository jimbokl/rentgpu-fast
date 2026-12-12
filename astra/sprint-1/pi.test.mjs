// Real Pi + a loopback SSE fixture. Only the optional local proxy is external code.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, copyFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const provider = "rentgpu-seppia-dflash2";
const model = "qwen4-35b-a3b-abliterated-q3-strata-1m";
const proxyDir = process.env.ASTRA_PROXY_DIR;

const noAnswer = [{ reasoning_content: "fixture" }, "length"];
const done = [{ content: "RESULT-71" }, "stop"];
const read = [{ tool_calls: [{ index: 0, id: "fixture-read", type: "function",
  function: { name: "read", arguments: JSON.stringify({path: "fixture.txt"}) } }] }, "tool_calls"];
const write = id => [{tool_calls: [{index: 0, id, type: "function",
  function: {name:"write", arguments: JSON.stringify({path:"result.txt",content:"OK"})}}]}, "tool_calls"];

async function runPi(t, script, {max = 8192, disabled = false, tools = false, live = false, explicit = false,
    fixture = "RESULT-71", observations = true, rpc = false} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "astra-pi-"));
  const home = join(dir, "home"), project = join(dir, "project");
  t.after(() => rm(dir, {recursive:true, force:true}));
  await mkdir(join(project, ".pi", "extensions"), {recursive:true});
  await mkdir(home);
  await copyFile(new URL("../.pi/extensions/astra.ts", import.meta.url), join(project, ".pi/extensions/astra.ts"));
  await writeFile(join(project, "fixture.txt"), fixture);
  const requests = [];
  const server = createServer(async (req, res) => {
    let str = "";
    for await (const part of req) str += part;
    if (!req.url.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
    requests.push(JSON.parse(str));
    if (live) {
      // Inject a 12-token server-side fault only on the first attempt.
      // Keep every message from Pi, translate the model ID and token field to Splash.
      const body = requests.at(-1), first = requests.length === 1;
      const upstream = request({hostname:"127.0.0.1",port:Number(process.env.ASTRA_SPLASH_PORT),
        method:"POST",path:"/v1/chat/completions",headers:{"Content-Type":"application/json"}},
        response => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
      upstream.on("error",()=>res.writeHead(502).end());
      upstream.end(JSON.stringify({
        model:"qwen4-abliterated",messages:body.messages,temperature:0,seed:1729,stream:true,
        stream_options:{include_usage:true},
        max_tokens:first ? 12 : (body.max_completion_tokens ?? body.max_tokens),
        enable_thinking:first || body.enable_thinking,
        reasoning_effort:first ? "high" : body.reasoning_effort
      }));
      return;
    }
    const [delta, finish] = script[requests.length-1] ?? done;
    res.writeHead(200, {"Content-Type":"text/event-stream"});
    const chunk = (part, reason) => res.write("data: "+JSON.stringify({
      model, object: "chat.completion.chunk", id: "stub-" + requests.length, created: 1,
      choices: [{index: 0, delta:part, finish_reason:reason}]
    })+"\n\n");
    chunk({role:"assistant"}, null);
    chunk(delta, null);
    chunk({}, finish);
    res.end('data: {"choices":[],"usage":{"prompt_tokens":70,"completion_tokens":12,"total_tokens":82}}\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  let port = server.address().port, budget;
  if (proxyDir) {
    const {modelProxy} = await import(pathToFileURL(join(proxyDir,"model-proxy.ts")));
    const config = await import(pathToFileURL(join(proxyDir,"generation.ts")));
    const proxy = modelProxy(0, port);
    t.after(() => proxy.close());
    port = await proxy.listen();
    // Released RentGPU and the experimental build have different generation schemas.
    budget = config.maxReasoningBudget === undefined ? undefined : 65536;
    proxy.setGeneration(config.generationSchema.parse({context:409600,
      maxOutput:Math.min(98304, config.maxGenerationOutput),temperature:null,reasoningBudget:budget,dflash:true}));
    proxy.allow(true,"seppia-dflash2");
  }
  const config = {providers:{[provider]:{
    baseUrl:"http://127.0.0.1:"+port+"/seppia-dflash2/v1", api:"openai-completions", apiKey:"local",
    models:[{id:model,name:"local fixture",reasoning:false,contextWindow:409600,maxTokens:max,input:["text"]}]
  }}};
  await writeFile(join(home, "models.json"),JSON.stringify(config));
  const rules = (await readFile(new URL("../.bb/AGENTS.md",import.meta.url),"utf8")).trim();
  const args = ["--agent-dir",home,"--offline",
    ...(explicit ? ["--no-approve","--extension",join(project,".pi/extensions/astra.ts")] : ["--approve"]),
    "--no-skills","--no-mcp",
    "--no-themes","--no-prompt-templates","--no-context-files","--session",join(dir,"session.jsonl"),
    "--provider",provider,"--model",model,"--mode",...(rpc ? ["rpc"] : ["json","--print"]),
    ...(tools ? ["--tools",tools,"--append-system-prompt",rules] : ["--no-tools"]),
    ...(live ? ["--system-prompt","Соблюдай формат ответа."] : []),
    ...(rpc ? [] : ["--", live ? "Вычисли (14 + 8) * 3. Ответь только числом." : "Return the fixture value."])];
  const task = promisify(execFile)("pi",args,{
    cwd:project,timeout:live ? 180000 : 30000,env:{PATH:process.env.PATH,HOME:home,ASTRA_RECOVERY:disabled?"0":"1",
      ASTRA_OBSERVATIONS:observations?"1":"0",NO_PROXY:"127.0.0.1"}
  });
  if (rpc) {
    let response="";
    task.child.stdout.on("data",chunk=>{
      response+=chunk;
      if (response.includes('"id":"budget"') && response.includes('"id":"commands"')) task.child.stdin.end();
    });
    task.child.stdin.write(JSON.stringify({id:"commands",type:"get_commands"})+"\n");
    task.child.stdin.write(JSON.stringify({id:"budget",type:"prompt",message:"/astra 409600 336126 98304 65536"})+"\n");
    const {stdout}=await task;
    return {requests,events:stdout.trim().split("\n").map(line=>JSON.parse(line))};
  }
  task.child.stdin.end();
  const {stderr} = await task;
  const entries = (await readFile(join(dir,"session.jsonl"),"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  const replies = entries.filter(row=>row.message?.role==="assistant").map(row=>row.message);
  const markers = entries.filter(row=>row.customType==="astra.recovery.v1");
  assert.doesNotMatch(stderr,/extension error|failed to load|invalid boundary/i);
  if (tools) for (const body of requests) {
    assert.equal(body.messages.filter(m=>m.role==="system").length,1);
    assert.equal(body.messages[0].content.split(rules).length,2);
  }
  if (tools === "write") assert.equal(await readFile(join(project,"result.txt"),"utf8"),"OK");
  return {requests, replies, markers, budget,
    toolResults:entries.filter(row=>row.message?.role==="toolResult").map(row=>row.message)};
}

if (process.env.ASTRA_SPLASH_PORT) test("live Splash recovers after an injected length limit",async t=>{
  const {requests:r,replies,markers}=await runPi(t,[],{live:true});
  t.diagnostic(JSON.stringify(replies.map(m=>({finish:m.stopReason,types:m.content.map(c=>c.type),
    durationMs:m.durationMs,output:m.usage.output,cached:m.usage.cacheRead}))));
  assert.equal(replies[0].stopReason,"length");
  assert.equal(markers.length,1);
  assert.equal(r.length,2);
  assert.deepEqual(r[1].messages,r[0].messages);
  assert.equal(replies[1].stopReason,"stop");
  assert.equal(replies[1].content.filter(c=>c.type==="text").map(c=>c.text).join("").trim(),"66");
});

test("Pi RPC exposes /astra and calculates without any model request",async t=>{
  const {requests,events}=await runPi(t,[],{rpc:true});
  assert.equal(requests.length,0);
  const commands=events.find(e=>e.id==="commands").data.commands;
  assert.equal(commands.filter(c=>c.name==="astra" && c.source==="extension").length,1);
  assert.equal(events.find(e=>e.id==="budget").success,true);
  assert.ok(events.some(e=>e.method==="notify" && e.message.endsWith("7938")));
});

test("Pi retries only the empty response, on the same input", async t => {
  const {requests:r, replies, markers, budget} = await runPi(t,[noAnswer,done]);
  assert.equal(r.length,2);
  assert.equal(markers.length,1);
  assert.equal(replies[0].stopReason,"length");
  assert.equal(replies[1].content[0].text,"RESULT-71");
  assert.deepEqual(r[1].messages,r[0].messages);
  assert.equal(r[0].max_completion_tokens ?? r[0].max_tokens,8192);
  assert.equal(r[1].max_completion_tokens ?? r[1].max_tokens,2048);
  assert.equal(r[1].enable_thinking,false);
  assert.equal(r[1].reasoning_effort,"none");
  if (budget != null) assert.equal(r[0].thinking_budget_tokens,budget);
  assert.equal(r[1].thinking_budget_tokens,undefined);
});

test("Pi keeps observations out of the journal and preserves them once on recovery",async t=>{
  const fixture = '{"name":"ETA","passed":2,"required":3}';
  const {requests:r,toolResults} = await runPi(t,[read,noAnswer,done],{tools:"read",fixture});
  assert.equal(toolResults.length,1);
  assert.equal(toolResults[0].content[0].text,fixture);
  assert.deepEqual(r[2].messages,r[1].messages);
  const data = r[1].messages.at(-1);
  assert.equal(data.role,"tool");
  assert.equal(data.content,fixture+"\n[ASTRA] ETA не прошёл все обязательные проверки.");
});

test("the two Pi features have independent switches",async t=>{
  const fixture='{"stock":null}';
  const {requests:r} = await runPi(t,[read,noAnswer,done],{tools:"read",fixture,observations:false});
  assert.equal(r.length,3);
  assert.equal(r[2].messages.at(-1).content,fixture);
  const {requests:s} = await runPi(t,[read,noAnswer],{tools:"read",fixture,disabled:true});
  assert.equal(s.length,2);
  assert.ok(s[1].messages.at(-1).content.includes("[ASTRA]"));
});

test("Pi keeps a previous tool call and result exactly once", async t => {
  const {requests:r,markers} = await runPi(t,[read,noAnswer,done],{tools:"read",max:98304});
  assert.equal(r.length,3);
  assert.equal(markers.length,1);
  assert.deepEqual(r[2].messages,r[1].messages);
  assert.equal(r[2].messages.filter(m=>m.role==="tool").length,1);
  assert.ok(JSON.stringify(r[2].messages.at(-1)).includes("RESULT-71"));
});

test("Pi refuses a duplicate write on recovery and returns to normal settings",async t=>{
  const {requests:r,markers}=await runPi(t,[write("write-1"),noAnswer,write("write-2"),done],{tools:"write"});
  assert.equal(markers.length,1);
  assert.equal(r.length,4);
  assert.deepEqual(r[2].messages,r[1].messages);
  const results=r[3].messages.filter(m=>m.role==="tool");
  assert.equal(results.length,2);
  assert.doesNotMatch(JSON.stringify(results[0]),/ASTRA:/);
  assert.match(JSON.stringify(results[1]),/ASTRA:/);
  assert.equal(r[3].max_completion_tokens ?? r[3].max_tokens,8192);
  assert.equal(r[3].enable_thinking,r[0].enable_thinking);
});

test("a second truncation ends the recovery", async t => {
  const {requests,markers} = await runPi(t,[noAnswer,noAnswer]);
  assert.equal(requests.length,2);
  assert.equal(markers.length,1);
});

test("explicit loading works without trusting all project files",async t=>{
  const {requests,markers}=await runPi(t,[noAnswer,done],{explicit:true});
  assert.equal(requests.length,2);
  assert.equal(markers.length,1);
});

for (const [label,reply,opts] of [
  ["control without recovery", noAnswer,{disabled:true}],
  ["explicit short response",noAnswer,{max:128}],
  ["normal completion",done,{}],
  ["partial user-visible text",[{content:"partial", reasoning_content:"x"},"length"],{}],
]) test(label, async t => {
  const {requests,markers}=await runPi(t,[reply],opts);
  assert.equal(requests.length,1);
  assert.equal(markers.length,0);
});
