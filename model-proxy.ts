import { createServer, request, type ClientRequest, type IncomingMessage } from "node:http";
import { pipeline } from "node:stream";
import { adaptiveEnabled, rosettaProfile, applyGeneration, defaultAgentLimit, defaultGeneration, seppiaDflashProfile, type AgentLimit, type EngineProfile, type Generation } from "./generation.ts";
import { emptyInference, usageReader, type Inference } from "./inference.ts";
import { recoverToolLoop } from "./tool-loop.ts";
import { adaptChat } from "./adaptive.ts";

export const modelPort = 18098;
export const tunnelPort = 18198;
const inferencePath = /^\/(?:v1\/)?(?:chat\/completions|completions|responses|embeddings|completion)\/?$/;
const chatPath = /^\/(?:v1\/)?chat\/completions\/?$/;
const maxChatBytes = 32 * 1024 * 1024;
const streamPauseMs = 8000;
const seppiaPrefix = `/${seppiaDflashProfile}`;
const transientConnectionErrors = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE"]);
type ActiveRequest = { startedAt: number; outputAt: number | null; admitted: boolean };

export function modelProxy(localPort = modelPort, upstreamPort = tunnelPort) {
  const active = new Map<IncomingMessage, ActiveRequest>();
  const queue = new Map<ActiveRequest, (admitted: boolean) => void>();
  let agentLimit = defaultAgentLimit;
  let admitted = 0;
  let lastActivity: number | null = null;
  let accepting = false;
  let activeProfile: EngineProfile = "strata";
  let generation = defaultGeneration;
  let totals: Inference = emptyInference;
  let llamaMetrics: { decode_tok_s: number; generated_tokens: number; ttft_s?: number; prefill_s: number;
    prompt_tokens?: number; reused_tokens?: number } | null = null;
  let epoch = 0;
  let unavailable = "Модель выключена. Запустите сервер в панели RentGPU Fast.";

  function admitRequests() {
    while (accepting && admitted < (activeProfile === rosettaProfile ? 1 : agentLimit)) {
      const next = queue.entries().next().value;
      if (!next) return;
      const [activity, resume] = next;
      queue.delete(activity);
      activity.admitted = true;
      admitted++;
      resume(true);
    }
  }

  function stopAccepting() {
    accepting = false;
    for (const resume of queue.values()) resume(false);
    queue.clear();
  }

  const server = createServer(async (incoming, outgoing) => {
    if (!accepting) {
      outgoing.writeHead(503, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ error: { message: unavailable } }));
      return;
    }
    const url = incoming.url ?? "/";
    const rosetta = url.startsWith("/rosetta/");
    if (rosetta !== (activeProfile === rosettaProfile)) {
      outgoing.writeHead(409, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ error: { message: rosetta ? "Запустите профиль Rosetta в RentGPU Fast." : "Активна Rosetta. В Pi выберите rentgpu-rosetta." } }));
      return;
    }
    const seppia = url.startsWith(`${seppiaPrefix}/`);
    if (seppia && activeProfile !== seppiaDflashProfile) {
      outgoing.writeHead(409, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ error: { message: "Запустите профиль Seppia · DFlash2 в RentGPU Fast." } }));
      return;
    }
    const path = rosetta ? url.slice("/rosetta".length) : seppia ? url.slice(seppiaPrefix.length) : url;
    const route = path.split("?")[0];
    if (rosetta && !(incoming.method === "GET" && route === "/v1/models" ||
        incoming.method === "POST" && chatPath.test(route) && (!incoming.headers["content-encoding"] || incoming.headers["content-encoding"] === "identity"))) {
      outgoing.writeHead(404, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ error: { message: "Rosetta поддерживает только текстовый Chat Completions и список моделей." } }));
      return;
    }
    const inference = incoming.method === "POST" && inferencePath.test(route);
    const headers = { ...incoming.headers, host: `127.0.0.1:${upstreamPort}` };
    delete headers.authorization;
    const currentEpoch = epoch;
    const activity: ActiveRequest | null = inference ? { startedAt: Date.now(), outputAt: null, admitted: false } : null;
    if (activity) active.set(incoming, activity);

    function finish(failed: boolean, usage: Inference["lastUsage"] = null) {
      if (!activity || !active.delete(incoming)) return;
      if (activity.admitted) admitted--;
      else {
        const resume = queue.get(activity);
        queue.delete(activity);
        resume?.(false);
      }
      if (currentEpoch === epoch) {
        lastActivity = Date.now();
        totals = {
          ...totals,
          requests: totals.requests + 1, failed: totals.failed + Number(failed), reported: totals.reported + Number(usage !== null),
          inputTokens: totals.inputTokens + (usage?.inputTokens ?? 0), outputTokens: totals.outputTokens + (usage?.outputTokens ?? 0),
          lastUsage: usage ?? totals.lastUsage,
          ...(!failed && totals.firstSuccessAt === undefined && { firstSuccessAt: lastActivity }),
        };
      }
      admitRequests();
    }

    let upstream: ClientRequest | undefined;
    outgoing.on("close", () => {
      upstream?.destroy();
      if (!outgoing.writableFinished) finish(true);
    });

    if (activity && !await new Promise<boolean>(resolve => {
      queue.set(activity, resolve);
      admitRequests();
    })) {
      if (!outgoing.destroyed) {
        outgoing.writeHead(503, { "Content-Type": "application/json", Connection: "close" });
        outgoing.end(JSON.stringify({ error: { message: unavailable } }));
      }
      finish(true);
      return;
    }

    let body: Buffer | undefined;
    if (inference && chatPath.test(route) && (!headers["content-encoding"] || headers["content-encoding"] === "identity")) {
      const options = generation;
      const chunks: Buffer[] = [];
      let bytes = 0;
      try {
        for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length;
          if (bytes > maxChatBytes) {
            outgoing.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
            outgoing.end(JSON.stringify({ error: { message: "Запрос превышает 32 МиБ." } }));
            incoming.resume();
            finish(true);
            return;
          }
          chunks.push(chunk);
        }
      } catch {
        finish(true);
        return;
      }
      body = Buffer.concat(chunks, bytes);
      try {
        const request = applyGeneration(JSON.parse(body.toString()), options, activeProfile);
        const adapted = activeProfile === seppiaDflashProfile && adaptiveEnabled(options)
          ? adaptChat(request, admitted > 1 || queue.size > 0) : request;
        body = Buffer.from(JSON.stringify(activeProfile === "strata" || rosetta ? adapted : recoverToolLoop(adapted)));
      }
      catch { /* Let the model server handle a malformed payload. */ }
      delete headers["transfer-encoding"];
      headers["content-length"] = String(body.length);
    }
    if (outgoing.destroyed || !accepting || epoch !== currentEpoch) {
      if (!outgoing.destroyed) {
        outgoing.writeHead(503, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error: { message: unavailable } }));
      }
      finish(true);
      return;
    }
    if (body === undefined) incoming.on("error", error => upstream?.destroy(error));

    function forward(retrying = false) {
      if (outgoing.destroyed) return;
      if (!accepting || epoch !== currentEpoch) {
        finish(true);
        outgoing.writeHead(503, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error: { message: unavailable } }));
        return;
      }

      const attempt = request({
        host: "127.0.0.1", port: upstreamPort, method: incoming.method, path, headers,
        ...(retrying && { agent: false }),
      });
      upstream = attempt;
      attempt.once("error", (error: NodeJS.ErrnoException) => {
        if (outgoing.destroyed) return;
        if (!retrying && body !== undefined && !outgoing.headersSent && transientConnectionErrors.has(error.code ?? "")) {
          setTimeout(() => forward(true), 200);
          return;
        }
        finish(true);
        if (!outgoing.headersSent) {
          outgoing.writeHead(502, { "Content-Type": "application/json" });
          outgoing.end(JSON.stringify({ error: { message: "Связь с моделью по SSH прервалась." } }));
        } else outgoing.end();
      });
      attempt.once("response", response => {
        const status = response.statusCode ?? 502;
        const success = status >= 200 && status < 300;
        let firstAt: number | undefined;
        const reader = activity && success ? usageReader(
          response.headers["content-type"]?.startsWith("text/event-stream") === true,
          () => { activity.outputAt = Date.now(); firstAt ??= activity.outputAt; },
        ) : null;
        if (reader) response.on("data", chunk => reader.write(chunk));
        outgoing.writeHead(status, response.headers);
        pipeline(response, outgoing, error => {
          const result = reader?.finish();
          if (rosetta && currentEpoch === epoch && activity && result?.timings && !result.failed && !error) {
            const row = result.timings;
            llamaMetrics = {
              decode_tok_s: row.predicted_per_second, generated_tokens: row.predicted_n,
              ttft_s: firstAt == null ? undefined : (firstAt - activity.startedAt) / 1000,
              prefill_s: row.prompt_ms / 1000, prompt_tokens: result.usage?.inputTokens, reused_tokens: row.cache_n,
            };
          }
          finish(Boolean(error) || !success || result?.failed === true, result?.usage);
        });
      });
      if (body === undefined) incoming.pipe(attempt);
      else attempt.end(body);
    }

    forward();
  });
  return {
    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(localPort, "127.0.0.1", () => { server.off("error", reject); resolve(); });
      });
      const address = server.address();
      return typeof address === "object" && address ? address.port : localPort;
    },
    close() { stopAccepting(); server.close(); server.closeAllConnections(); },
    allow(value: boolean, profile: EngineProfile = "strata") {
      activeProfile = profile;
      if (value) { accepting = true; admitRequests(); }
      else stopAccepting();
    },
    setAgentLimit(value: AgentLimit) { agentLimit = value; admitRequests(); },
    setUnavailable(message: string) { unavailable = message; },
    arm() { if (lastActivity === null) lastActivity = Date.now(); },
    reset() { lastActivity = null; },
    activity() {
      let streaming = 0;
      let paused = 0;
      const now = Date.now();
      for (const { outputAt } of active.values()) {
        if (outputAt === null) continue;
        if (now - outputAt < streamPauseMs) streaming++;
        else paused++;
      }
      const oldestRequestAt = active.values().next().value?.startedAt ?? null;
      return { active: active.size, queued: queue.size, streaming, paused, oldestRequestAt, lastActivity };
    },
    setGeneration(value: Generation) { generation = value; },
    setInference(value: Inference) { epoch++; totals = value; llamaMetrics = null; },
    llamaMetrics() { return llamaMetrics; },
    inference() { return totals; },
  };
}
