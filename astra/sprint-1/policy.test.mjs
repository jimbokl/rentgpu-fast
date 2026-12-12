import assert from "node:assert/strict";
import test from "node:test";
import astra, {onlyThinking} from "../.pi/extensions/astra.ts";
import {audit, emptyReport} from "./audit.mjs";

const model = {id:"qwen4-35b-a3b-abliterated-q3-strata-1m", provider:"rentgpu-seppia-dflash2",
  api:"openai-completions", baseUrl:"http://127.0.0.1:18098/seppia-dflash2/v1"};
const empty = {role:"assistant", provider:model.provider, model:model.id, stopReason:"length",
  content:[{type:"thinking",thinking:"private"}],usage:{output:8192,cacheRead:1000},durationMs:50};
const payload = {model:model.id,max_tokens:8192,messages:[{role:"user",content:"test"}]};
const context = {pendingMessages:[],llmMessages:[{role:"user"},empty]};
const end = {message:empty,messageEntryId:"a",outcome:"completed",toolResults:[],entries:[],context};
const write = {toolName:"write",input:{path:"a",content:"b"}};

function active({modelChanges, body, ctxChanges}={}) {
  const handlers = {};
  astra({registerCommand(){},on(key,fn) {handlers[key]=fn;}});
  const ctx = {model:{...model,...modelChanges},hasPendingMessages:()=>false,...ctxChanges};
  const emit = (key,event={}) => handlers[key](event,ctx);
  emit("before_agent_start",{messageType:"user"});
  emit("before_provider_request",{payload:{...payload,...body}});
  return emit;
}

for (const [label,extra] of [
  ["actual tool result",{toolResults:[{role:"toolResult"}]}],
  ["even an incomplete tool call",{message:{...empty,content:[...empty.content,{type:"toolCall"}]}}],
  ["unknown content",{message:{...empty,content:[...empty.content,{type:"image"}]}}],
  ["error",{outcome:"error"}],
  ["abort",{outcome:"aborted"}],
  ["another extension requests continuation",{continue:true}],
  ["another extension edited the context",{entries:[{type:"custom"}]}],
  ["queued follow-up",{context:{...context,pendingMessages:[{role:"user"}]}}],
  ["missing message id",{messageEntryId:undefined}],
  ["context no longer ends in this turn",{context:{...context,llmMessages:[empty,{role:"user"}]}}]
]) test("skip on "+label,()=>assert.equal(active()("turn_end",{...end,...extra}),undefined));

for (const [label,setup] of [
  ["different provider",{modelChanges:{provider:"other"}}],
  ["other backend",{modelChanges:{baseUrl:"http://127.0.0.1:18098/v1"}}],
  ["different model",{modelChanges:{id:"other"}}],
  ["thinking off",{body:{enable_thinking:false}}],
  ["conflicting limits",{body:{max_completion_tokens:128}}],
  ["pending input",{ctxChanges:{hasPendingMessages:()=>true}}],
  ["cancel signal",{ctxChanges:{signal:{aborted:true}}}]
]) test("ignore "+label,()=>assert.equal(active(setup)("turn_end",end),undefined));

test("recovery keeps the smaller original cap and doesn't mutate the request",()=>{
  const body={...payload,max_tokens:1024,chat_template_kwargs:{keep:1}};
  const run=active({body});
  assert.equal(run("turn_end",end).continue,true);
  const retry=run("before_provider_request",{payload:body});
  assert.equal(retry.max_tokens,1024);
  assert.deepEqual(retry.chat_template_kwargs,{keep:1,enable_thinking:false});
  assert.equal(body.enable_thinking,undefined);
  assert.equal(run("turn_end",end),undefined);
  assert.equal(run("before_provider_request",{payload:body}),undefined);
});

test("equivalent write is blocked only on the recovery step",()=>{
  const run=active();
  assert.equal(run("tool_call",write),undefined);
  run("turn_end",end);
  run("before_provider_request",{payload});
  assert.equal(run("tool_call",{toolName:"write",input:{content:"b",path:"a"}}).block,true);
  assert.equal(run("tool_call",{...write,input:{path:"b",content:"b"}}),undefined);
  assert.equal(run("tool_call",{toolName:"read",input:{path:"a"}}),undefined);
  run("agent_settled");
  assert.equal(run("tool_call",write),undefined);
});

test("only thinking means no useful text, even with multiple blocks",()=>{
  const blank={...empty,content:[...empty.content,{type:"text",text:" \n"}]};
  assert.equal(onlyThinking(blank),true);
  assert.equal(onlyThinking({...empty,content:[]}),false);
  assert.equal(onlyThinking({...empty,stopReason:"stop"}),false);
  assert.equal(onlyThinking({...empty,content:[...empty.content,{type:"text",text:"0"}]}),false);
});

test("audit distinguishes cache miss, missing data and separate sessions",async()=>{
  const report=emptyReport();
  const ok={...empty,stopReason:"stop",content:[{type:"text",text:"private"}],usage:{output:3,cacheRead:0}};
  const line=message=>JSON.stringify({timestamp:"2026-01-01",message});
  const slot={readyAt:0,stoppedAt:Date.parse("2027-01-01")};
  await audit([line({role:"toolResult"}),line(empty),
    JSON.stringify({timestamp:"2026-01-01",type:"custom",customType:"astra.recovery.v1"}),
    line(ok),line({...ok,usage:{output:1}}),"{"],slot,report);
  await audit([line(ok)],slot,report);
  assert.equal(report.outputs,4);
  assert.equal(report.malformed,1);
  assert.equal(report.sessions,2);
  assert.equal(report.thinkingOnly.afterTool,1);
  assert.equal(report.cache.afterThinkingOnly.zero,1);
  assert.equal(report.cache.afterOther.known,0);
  assert.equal(report.cache.afterOther.missing,1);
  assert.equal(report.recovery.nextText,1);
  assert.ok(!JSON.stringify(report).includes("private"));
});

test("a later user message cannot count as automatic recovery",async()=>{
  const report=emptyReport();
  const rows=[{type:"custom",customType:"astra.recovery.v1"},{message:{role:"user"}},
    {message:{...empty,stopReason:"stop",content:[{type:"text",text:"answer"}]}}];
  await audit(rows.map(row=>JSON.stringify({...row,timestamp:"2026-01-01"})),
    {readyAt:0,stoppedAt:Date.parse("2027-01-01")},report);
  assert.equal(report.recovery.requested,1);
  assert.equal(report.recovery.missing,1);
  assert.equal(report.recovery.nextText,0);
});
