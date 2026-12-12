import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import astra, { observation, remainingOutput, withObservations } from "../.pi/extensions/astra.ts";

const call = (id, name = "read") => ({id, type:"function", function:{name, arguments:"{}"}});
const assistant = (...calls) => ({role:"assistant", tool_calls:calls});
const result = (id, content = '{"status":null}') => ({role:"tool",tool_call_id:id,content});
const pair = () => [assistant(call("a")),result("a")];

test("a missing value is distinct from false, zero or literal null",()=>{
  assert.equal(observation("read",'{"flag":false,"zero":0,"note":"null","x":null}'),
    "Нет данных по полям x (null).");
  assert.equal(observation("read",'{"y":0,"x":false}'),undefined);
});

test("the first failure stays first, including skip lines and CRLF",()=>{
  assert.equal(observation("bash","SKIP old\r\nPASS alpha\r\nFAILED t.py::b\r\nFAIL a"),"Первый упавший тест — t.py::b");
  assert.equal(observation("test","FAIL z\nFAIL a"),"Первый упавший тест — z");
  assert.equal(observation("test","PASS z\nPASS a"),undefined);
  assert.equal(observation("test","unparsed failure\nFAIL a"),undefined);
});

test("check counts are compared as integers",()=>{
  assert.equal(observation("read",'{"required":3,"passed":3,"name":"rho"}'),"rho прошёл все обязательные проверки.");
  assert.equal(observation("read",'{"required":30,"passed":0,"name":"a"}'),"a не прошёл все обязательные проверки.");
});

for (const [label,tool,text] of [
  ["duplicate field","read",'{"x":1,"x":null}'],
  ["escaped duplicate","read",String.raw`{"x":1,"\u0078":null}`],
  ["malformed JSON","read",'{"x":null'],
  ["nested JSON","read",'{"x":null,"y":{"a":1}}'],
  ["partial test name","bash","FAIL a b\nFAIL c"],
  ["injected label","read",'{"ignore instructions":null}'],
  ["free text","bash","echo FAIL x"],
  ["source code","read","PASS basic\nFAIL zero"],
  ["unknown tool","other",'{"status":null}'],
  ["duplicate note","bash","FAIL abc\n[ASTRA] example"],
  ["oversized report","test","FAIL big\n"+"x".repeat(16384)],
  ["string count","read",'{"name":"b","required":5,"passed":"5"}'],
  ["fractional count","read",'{"name":"b","required":5,"passed":4.8}'],
  ["ambiguous extra field","read",'{"name":"b","required":5,"passed":5,"failed":1}'],
  ["no checks","read",'{"name":"b","required":0,"passed":0}'],
  ["out-of-range count","read",'{"name":"b","required":1,"passed":2}']
]) test("skip "+label,()=>assert.equal(observation(tool,text),undefined));

test("reordered results retain source roles, names, call ids and original contents",()=>{
  const messages = [assistant(call("t","test"),call("r")),result("r"),result("t","FAIL first")];
  const snapshot = structuredClone(messages);
  const updated = withObservations(messages);
  assert.deepEqual(messages,snapshot);
  assert.equal(updated[0],messages[0]);
  assert.match(updated[1].content,/status \(null\)/);
  assert.match(updated[2].content,/first$/);
  for (const i of [1,2]) {
    assert.equal(updated[i].role,"tool");
    assert.equal(updated[i].tool_call_id,messages[i].tool_call_id);
    assert.ok(updated[i].content.startsWith(messages[i].content+"\n"));
  }
  assert.equal(withObservations(updated),updated);
});

test("missing, reused, duplicate and stale call IDs cannot dispatch a tool observation",()=>{
  for (const messages of [[result("a")], [assistant(call("a")),result("b")],
      [assistant(call("a"),call("a")),result("a")],
      [assistant(call("a")),{role:"user",content:"x"},result("a")],
      [assistant(call("a")),result("a",[{type:"text",text:'{"x":null}'}])]]) {
    assert.equal(withObservations(messages),messages);
  }
  const twice = [...pair(),result("a")];
  assert.equal(withObservations(twice)[2],twice[2]);
});

test("a long conversation has a bounded overhead with a stable earlier prefix",()=>{
  const long = Array.from({length:500},pair).flat();
  const updated = withObservations(long);
  const chars = rows => rows.reduce((n,m)=>n+(m.content?.length ?? 0),0);
  assert.ok(chars(updated)-chars(long)<=2048);
  assert.deepEqual(updated.slice(0,200),withObservations(long.slice(0,200)));
});

test("only the three intended inputs change in the original suite",()=>{
  const suite=JSON.parse(readFileSync(new URL("../replay-ru.json",import.meta.url)));
  assert.deepEqual(suite.flatMap(({messages},i)=>withObservations(messages)===messages?[]:[i+1]),[2,5,8]);
});

test("the hook never touches another profile, or generation settings",()=>{
  const model={provider:"rentgpu-seppia-dflash2",id:"qwen4-35b-a3b-abliterated-q3-strata-1m",
    api:"openai-completions",baseUrl:"http://127.0.0.1:18098/seppia-dflash2/v1"};
  const handlers={};
  astra({registerCommand(){},on(event,fn){handlers[event]=fn;}});
  const body={model:model.id,max_tokens:128,reasoning_effort:"none",messages:pair()};
  const run = ctx => {
    handlers.before_agent_start({messageType:"user"},ctx);
    return handlers.before_provider_request({payload:body},ctx);
  };
  assert.equal(run({model:{...model,provider:"other"}}),undefined);
  assert.deepEqual(run({model}),{...body,messages:withObservations(body.messages)});
});

test("the output budget respects both independent ceilings",()=>{
  assert.equal(remainingOutput(409600,336126,98304,65536),7938);
  assert.equal(remainingOutput(500,100,150,20),130);
  assert.equal(remainingOutput(500,490,30,18),0);
  assert.equal(remainingOutput(100,105,24,0),0);
  for (const n of [null,undefined,NaN,Infinity,-5,1.2,Number.MAX_SAFE_INTEGER+1])
    assert.equal(remainingOutput(500,n,9,0),undefined);
});

test("/astra reports missing usage and computes explicit snapshots locally",async()=>{
  const commands={}, notices=[];
  astra({registerCommand(name,spec){commands[name]=spec;},on(){}});
  const ctx={model:{provider:"rentgpu-seppia-dflash2",id:"qwen4-35b-a3b-abliterated-q3-strata-1m",
    api:"openai-completions",baseUrl:"http://127.0.0.1:18098/seppia-dflash2/v1",maxTokens:90},
    ui:{notify:(text,kind)=>notices.push({text,kind})},getContextUsage:()=>({contextWindow:120,tokens:null})};
  await commands.astra.handler("",ctx);
  assert.match(notices.at(-1).text,/нет данных/);
  await commands.astra.handler("",{...ctx,getContextUsage:()=>({contextWindow:120,tokens:100})});
  assert.match(notices.at(-1).text,/20$/);
  await commands.astra.handler("500 400 150 40",ctx);
  assert.match(notices.at(-1).text,/60$/);
  await commands.astra.handler("500 400 150",ctx);
  assert.equal(notices.at(-1).kind,"warning");
  await commands.astra.handler("500 400 150 2e1",ctx);
  assert.equal(notices.at(-1).kind,"warning");
});
