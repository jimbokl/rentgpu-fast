import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { adaptChat } from "../adaptive.ts";
import { supportsGpu } from "../teraferma.ts";
import { modelProxy } from "../model-proxy.ts";
import { defaultGeneration } from "../generation.ts";

const edit = { type: "function", function: { name: "edit" } };
const chat = (content) => ({ messages: [{ role: "user", content }], tools: [edit] });

test("Astra keeps the prefix stable and retries failed edits with reasoning", () => {
  const task = chat([{ type: "text", text: "Замени 12 на 15 в config.json" }]);
  const fast = adaptChat(task, false);
  assert.equal(fast.enable_thinking, false);
  assert.equal(task.messages.length, 1);
  assert.match(fast.messages[0].content, /unique exact match/);
  task.messages.push({ role: "tool", content: "Error: ambiguous match" });
  const retry = adaptChat(task, true);
  assert.equal(retry.thinking_budget_tokens, 1024);
  assert.deepEqual(retry.messages[0], fast.messages[0]);
  assert.equal(adaptChat(chat("Replace auth.ts and review security"), false).enable_thinking, true);
});

test("honors explicit reasoning controls and bounds legacy budgets", () => {
  const body = chat("Explain the parser");
  assert.equal(adaptChat(body, false).thinking_budget_tokens, 3072);
  assert.equal(adaptChat(chat("xhigh debug"), true).thinking_budget_tokens, 8192);
  assert.equal(adaptChat({ ...body, thinking_budget_tokens: 512 }, true).thinking_budget_tokens, 512);
  assert.equal(adaptChat({ ...body, reasoning_effort: "xhigh", thinking_budget_tokens: 65536 }, true).thinking_budget_tokens, 1024);
  assert.equal(adaptChat({ ...body, chat_template_kwargs: { enable_thinking: false } }, true).thinking_budget_tokens, undefined);
  assert.equal(adaptChat({ ...body, reasoning_effort: "none" }, true).enable_thinking, undefined);
  assert.equal(supportsGpu("seppia-dflash2", "rtx-3090"), true);
  assert.equal(supportsGpu("seppia", "rtx-3090"), false);
  assert.equal(supportsGpu("seppia-dflash2", "rtx-5090"), false);
});

test("three simultaneous requests use shared pressure, opt-out and Strata stay untouched", async t => {
  const bodies = [];
  const pending = [];
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    pending.push(res);
    if (bodies.length >= 3) for (const response of pending.splice(0)) response.end("{}");
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = modelProxy(0, upstream.address().port);
  t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const url = `http://127.0.0.1:${await proxy.listen()}/v1/chat/completions`;
  proxy.allow(true, "seppia-dflash2");
  const send = async () => (await fetch(url, { method: "POST", body: JSON.stringify(chat("Check tests")), signal: AbortSignal.timeout(5000) })).text();
  await Promise.all([send(), send(), send()]);
  assert.ok(bodies.filter(b => b.thinking_budget_tokens === 1024).length >= 2);
  proxy.setGeneration({ ...defaultGeneration, adaptive: false });
  await send();
  proxy.setGeneration(defaultGeneration);
  proxy.allow(true, "strata");
  await send();
  for (const b of bodies.slice(3)) {
    assert.equal(b.thinking_budget_tokens, undefined);
    assert.deepEqual(b.messages, chat("Check tests").messages);
  }
});
