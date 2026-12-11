import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  experimental_createBridgeDeltaEventCollector as createCollector,
  experimental_createBridgeJsonRpcTestHarness as createHarness,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { experimental_providerBridge as bridge } from "../host.ts";

const root = await mkdtemp(join(tmpdir(), "rentgpu-freehand-"));
const data = join(root, "freehand");
const freehand = process.argv[2] ?? join(homedir(), ".local/share/rentgpu-fast/freehand/bin/freehand");
const model = "qwen4-35b-a3b-abliterated-q3-strata-1m";
const marker = "BB-NATIVE-FREEHAND-OK";
const threadId = "thr_rentgpu_native_smoke";
await mkdir(data);
await writeFile(join(data, "config.json"), JSON.stringify({
  provider: "openai-chat", context_window: 65536, max_output_tokens: 2048,
  session_titles: "off", unbounded_connection_retries: false,
}));

const requests = [];
const server = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  requests.push({ path: req.url, body: JSON.parse(text) });
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content: marker } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 24, completion_tokens: 5, total_tokens: 29 } },
  ];
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify({ id: "local", object: "chat.completion.chunk", created: 0, model, ...chunk })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

const harness = createHarness(bridge.handleLine);
const collector = createCollector("rentgpu-freehand");
let id = 0;
async function request(method, params) {
  const key = `smoke-${++id}`;
  harness.sendRequest(key, method, params);
  for (let n = 0; n < 150 && !harness.hasResponse(key); n++) await sleep(20);
  assert.ok(harness.hasResponse(key), `No response for ${method}`);
  const result = await harness.waitForResponse(key);
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  return result.result;
}

try {
  const options = {
    model: "acp-default", reasoningLevel: "none", permissionMode: "full", permissionScope: "full",
    approvalReviewer: null, permissionEscalation: null,
    providerOptions: {
      acpDialect: "acp",
      acpLaunchSpec: {
        displayName: "Microsoft Freehand · RentGPU Fast", command: freehand,
        args: ["--provider", "openai-chat", "--api-base", `http://127.0.0.1:${server.address().port}/v1`,
          "--api-key-env", "RENTGPU_FREEHAND_KEY", "--model", model, "acp"],
        env: { FREEHAND_HOME: data, RENTGPU_FREEHAND_KEY: "local" },
      },
    },
  };
  await request("initialize", { protocolVersion: 2, client: { name: "rentgpu-smoke", version: "0.2.0" }, grammarVersions: [3, 3] });
  const catalog = await request("model/list", { providerId: "rentgpu-freehand", providerOptions: options.providerOptions });
  assert.equal(catalog.models[0].displayName, "Qwen4 35B · RentGPU Fast");
  const opened = await request("thread/start", { threadId, cwd: root, instructionMode: "append", options });
  await request("turn/start", { threadId, providerThreadId: opened.providerThreadId, clientRequestId: "creq_abcd234567", options,
    input: [{ type: "text", text: "Return the fixture marker", mentions: [] }] });

  const events = [];
  for (let n = 0; n < 200 && !events.some(event => event.type === "turn/completed"); n++) {
    await sleep(20);
    events.push(...harness.takeMessages().flatMap(message => collector.assembleMessage(message)));
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/v1/chat/completions");
  assert.equal(requests[0].body.model, model);
  assert.equal(requests[0].body.max_tokens, 2048);
  assert.ok(events.some(event => event.type === "turn/completed"));
  assert.ok(JSON.stringify(events).includes(marker));
} finally {
  bridge.onClose?.();
  harness.restore();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { force: true, recursive: true });
}
console.log(`BB bridge → Microsoft Freehand → loopback Chat Completions returned ${marker}`);
