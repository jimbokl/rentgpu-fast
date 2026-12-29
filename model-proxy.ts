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
type Admission = "ready" | "stopped" | "memory";
type MemorySample = { availableMiB: number; memoryMode: "normal" | "serial" | "pause" };
const memoryLifetimeMs = 25_000;
const memoryWaitMs = 25_000;

function seppiaDiagnostic(status: number, raw: Buffer, retryAfter?: string) {
  try {
    const error = JSON.parse(raw.toString())?.error;
    if (status === 503 && error?.type === "server_busy" &&
        error.message === "server busy: request queue is full" && /^[1-3]$/.test(retryAfter ?? "")) {
      return { kind: "busy", delayMs: Number(retryAfter) * 1000 } as const;
    }
    if (status === 400 && error?.param === "messages" && typeof error.message === "string") {
      const match = /^prompt has (\d{1,10}) tokens; the model context is (\d{1,10})$/.exec(error.message);
      if (match && Number(match[1]) >= Number(match[2]) && Number(match[2]) > 0) {
        return { kind: "overflow", size: Number(match[1]), limit: Number(match[2]) } as const;
      }
    }
  } catch { /* Forward unknown responses as received. */ }
}

export function modelProxy(localPort = modelPort, upstreamPort = tunnelPort, streamIdleMs = 120_000,
                           mode: "rental" | "local" = "rental") {
  const local = mode === "local";
  const active = new Map<IncomingMessage, ActiveRequest>();
  const queue = new Map<ActiveRequest, (result: Admission) => void>();
  let memory: MemorySample | undefined;
  let memoryExpiry: NodeJS.Timeout | undefined;
  let memoryDeadline: NodeJS.Timeout | undefined;
  let cycle = 0;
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
    if (memory?.memoryMode === "pause") {
      if (queue.size && !memoryDeadline) {
        memoryDeadline = setTimeout(() => {
          memoryDeadline = undefined;
          for (const resume of queue.values()) resume("memory");
          queue.clear();
        }, memoryWaitMs);
      }
      if (!queue.size) { clearTimeout(memoryDeadline); memoryDeadline = undefined; }
      return;
    }
    clearTimeout(memoryDeadline);
    memoryDeadline = undefined;
    const limit = activeProfile === rosettaProfile || memory?.memoryMode === "serial" ? 1 : agentLimit;
    while (accepting && admitted < limit) {
      const next = queue.entries().next().value;
      if (!next) return;
      const [activity, resume] = next;
      queue.delete(activity);
      activity.admitted = true;
      admitted++;
      resume("ready");
    }
  }

  function clearMemory() {
    clearTimeout(memoryExpiry);
    clearTimeout(memoryDeadline);
    memoryDeadline = memoryExpiry = undefined;
    memory = undefined;
  }

  function sampleMemory(availableMiB: number) {
    if (!accepting || (activeProfile !== "seppia" && activeProfile !== seppiaDflashProfile) ||
        !Number.isSafeInteger(availableMiB) || availableMiB < 0) return;
    // A lower release threshold for the pause keeps one worker moving.
    // Require 3 GiB before returning to parallel execution after pressure.
    const recovering = memory !== undefined && memory.memoryMode !== "normal";
    memory = { availableMiB, memoryMode: availableMiB < 1024 ? "pause"
      : availableMiB < (recovering ? 3072 : 2048) ? "serial" : "normal" };
    clearTimeout(memoryExpiry);
    memoryExpiry = setTimeout(() => { clearMemory(); admitRequests(); }, memoryLifetimeMs);
    admitRequests();
  }

  function stopAccepting() {
    accepting = false;
    cycle++;
    clearMemory();
    for (const resume of queue.values()) resume("stopped");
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
    const localProtocol = local && /^\/v1\/(?:messages|responses)\/?$/.test(route);
    const inference = incoming.method === "POST" && (inferencePath.test(route) || localProtocol);
    const headers = { ...incoming.headers, host: `127.0.0.1:${upstreamPort}` };
    delete headers.authorization;
    const currentEpoch = epoch;
    const currentCycle = cycle;
    const profile = activeProfile;
    const chat = inference && (chatPath.test(route) || localProtocol);
    const seppiaChat = chat &&
      (activeProfile === "seppia" || activeProfile === seppiaDflashProfile);
    if (local && route === "/health") {
      outgoing.setHeader("X-REngine-Gateway", "0.5.6");
      outgoing.setHeader("X-REngine-Active", active.size);
      outgoing.setHeader("X-REngine-Queued", queue.size);
      outgoing.setHeader("X-REngine-Memory", memory?.memoryMode ?? "unknown");
      if (memory) outgoing.setHeader("X-REngine-Available-MiB", memory.availableMiB);
    }
    const activity: ActiveRequest | null = inference ? { startedAt: Date.now(), outputAt: null, admitted: false } : null;
    if (activity) active.set(incoming, activity);

    function finish(failed: boolean, usage: Inference["lastUsage"] = null) {
      if (!activity || !active.delete(incoming)) return;
      if (activity.admitted) admitted--;
      else {
        const resume = queue.get(activity);
        queue.delete(activity);
        resume?.("stopped");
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
    let retryTimer: NodeJS.Timeout | undefined;
    outgoing.on("close", () => {
      clearTimeout(retryTimer);
      upstream?.destroy();
      if (!outgoing.writableFinished) finish(true);
    });

    const admission = activity ? await new Promise<Admission>(resolve => {
      queue.set(activity, resolve);
      admitRequests();
    }) : "ready";
    function rejectAdmission(lowMemory: boolean) {
      if (!outgoing.destroyed) {
        outgoing.writeHead(503, { "Content-Type": "application/json", Connection: "close", ...(lowMemory && { "Retry-After": "8" }) });
        outgoing.end(JSON.stringify({ error: lowMemory
          ? { message: "Недостаточно ОЗУ на сервере. Повторите запрос позже.", type: "server_busy", code: "memory_pressure" }
          : { message: unavailable } }));
      }
      finish(true);
    }
    if (admission !== "ready") return rejectAdmission(admission === "memory");
    if (profile !== activeProfile || currentCycle !== cycle || epoch !== currentEpoch) return rejectAdmission(false);

    let body: Buffer | undefined;
    let streamingChat = false;
    if (chat && (!headers["content-encoding"] || headers["content-encoding"] === "identity")) {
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
        const parsed = JSON.parse(body.toString());
        streamingChat = seppiaChat && parsed?.stream === true;
        // Local Pi and the guest harness own their budgets and tool history.
        // Preserve the exact bytes, including large integer IDs and whitespace.
        if (!local) {
          const request = applyGeneration(parsed, options, activeProfile);
          const adapted = activeProfile === seppiaDflashProfile && adaptiveEnabled(options)
            ? adaptChat(request, admitted > 1 || queue.size > 0) : request;
          body = Buffer.from(JSON.stringify(activeProfile === "strata" || rosetta ? adapted : recoverToolLoop(adapted)));
        }
      }
      catch { /* Let the model server handle a malformed payload. */ }
      delete headers["transfer-encoding"];
      headers["content-length"] = String(body.length);
    }
    if (body === undefined) incoming.on("error", error => upstream?.destroy(error));

    function forward(retrying = false) {
      if (outgoing.destroyed) return;
      if (!accepting || epoch !== currentEpoch || currentCycle !== cycle || profile !== activeProfile) return rejectAdmission(false);
      if (retrying && memory?.memoryMode === "pause") return rejectAdmission(true);

      const attempt = request({
        host: "127.0.0.1", port: upstreamPort, method: incoming.method, path, headers,
        ...(retrying && { agent: false }),
      });
      upstream = attempt;
      let receivedHeaders = false;
      // Seppia emits SSE keep-alives even during prefill. Never put a total
      // duration limit on generation or a short idle limit on non-streaming jobs.
      if (streamingChat) attempt.setTimeout(streamIdleMs, () => {
        if (attempt !== upstream || outgoing.destroyed || outgoing.writableEnded) return;
        finish(true);
        if (outgoing.headersSent) outgoing.destroy();
        else {
          outgoing.writeHead(504, { "Content-Type": "application/json" });
          outgoing.end(JSON.stringify({ error: { code: "stream_timeout", message: "Seppia перестала отвечать." } }));
        }
        attempt.destroy();
      });
      attempt.once("error", (error: NodeJS.ErrnoException) => {
        if (outgoing.destroyed || outgoing.writableEnded || receivedHeaders) return;
        if (!local && !retrying && body !== undefined && !outgoing.headersSent && transientConnectionErrors.has(error.code ?? "")) {
          retryTimer = setTimeout(() => forward(true), 200);
          return;
        }
        finish(true);
        if (!outgoing.headersSent) {
          outgoing.writeHead(502, { "Content-Type": "application/json" });
          outgoing.end(JSON.stringify({ error: { message: "Связь с моделью по SSH прервалась." } }));
        } else outgoing.end();
      });
      attempt.once("response", async response => {
        receivedHeaders = true;
        const status = response.statusCode ?? 502;
        const length = Number(response.headers["content-length"]);
        // Only inspect bounded, plain JSON diagnostics from Seppia. A 503
        // with Retry-After can also mean a lost CUDA context.
        if (seppiaChat && body !== undefined && (status === 400 || status === 503) &&
            length > 0 && length <= 8192 && !response.headers["content-encoding"] &&
            response.headers["content-type"]?.startsWith("application/json")) {
          const chunks: Buffer[] = [];
          try {
            for await (const chunk of response) chunks.push(chunk);
          } catch {
            finish(true);
            outgoing.destroy();
            return;
          }
          if (outgoing.destroyed) return;
          const raw = Buffer.concat(chunks);
          const diagnostic = seppiaDiagnostic(status, raw, response.headers["retry-after"]);
          if (diagnostic?.kind === "busy" && !retrying && memory?.memoryMode !== "pause") {
            retryTimer = setTimeout(() => forward(true), diagnostic.delayMs);
            return;
          }
          if (diagnostic?.kind === "overflow") {
            outgoing.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            outgoing.end(JSON.stringify({ error: {
              type: "invalid_request_error", param: "messages", code: "context_length_exceeded",
              // The isolated guest harness validates Seppia's original counts before translating this error.
              message: local ? `prompt has ${diagnostic.size} tokens; the model context is ${diagnostic.limit}`
                : `This model's maximum context length is ${diagnostic.limit} tokens. The input contains ${diagnostic.size} tokens. Compact the history or start a new chat.`,
            } }));
          } else {
            outgoing.writeHead(status, response.headers);
            outgoing.end(raw);
          }
          finish(true);
          return;
        }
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
      if (profile !== activeProfile) clearMemory();
      activeProfile = profile;
      if (value) { accepting = true; admitRequests(); }
      else stopAccepting();
    },
    setAgentLimit(value: AgentLimit) { agentLimit = value; admitRequests(); },
    sampleMemory,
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
      return { active: active.size, queued: queue.size, streaming, paused, oldestRequestAt, lastActivity, ...memory };
    },
    setGeneration(value: Generation) { generation = value; },
    setInference(value: Inference) { epoch++; clearMemory(); totals = value; llamaMetrics = null; admitRequests(); },
    llamaMetrics() { return llamaMetrics; },
    inference() { return totals; },
  };
}
