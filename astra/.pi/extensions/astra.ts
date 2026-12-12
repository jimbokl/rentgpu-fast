/**
 * ASTRA · compact tool observations and one bounded recovery for RentGPU Seppia.
 * Local to this project. Pi keeps the original response in its append-only log.
 */
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";

const provider = "rentgpu-seppia-dflash2";
const modelId = "qwen4-35b-a3b-abliterated-q3-strata-1m";
const recoveryLimit = 2048;

export function isTarget(model: ExtensionContext["model"]) {
  return model?.provider === provider && model.id === modelId && model.api === "openai-completions" &&
    /^http:\/\/127\.0\.0\.1:\d+\/seppia-dflash2\/v1\/?$/.test(model.baseUrl);
}

export function onlyThinking(message: TurnEndEvent["message"]) {
  return message?.role === "assistant" && message.provider === provider && message.model === modelId &&
    message.stopReason === "length" && Array.isArray(message.content) &&
    message.content.some(part => part?.type === "thinking") &&
    message.content.every(part => part?.type === "thinking" ||
      (part?.type === "text" && typeof part.text === "string" && !part.text.trim()));
}

// Retain only fingerprints of calls during the current run. Handle reordered JSON keys.
function fingerprint(name: string, input: unknown): string {
  const serialized = JSON.stringify([name, input], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  return createHash("sha256").update(serialized).digest("hex");
}

// Extract facts from bounded, flat reports only. Never copy free text to a higher role.
export function observation(tool: string, raw: string): string | undefined {
  if (!raw || raw.length > 16384 || raw.includes("[ASTRA]")) return;
  const text = raw.trim();
  if (["test", "bash", "run_tests"].includes(tool) && !text.startsWith("{")) {
    for (const line of text.split(/\r?\n/)) {
      const step = /^(PASS|FAIL|FAILED|SKIP)\s+([\w./:-]{1,100})$/.exec(line.trim());
      if (!step) return;
      if (step[1].startsWith("FAIL")) return "Первый упавший тест — " + step[2];
    }
    return;
  }
  if (!["read", "bash", "test", "run_tests"].includes(tool) || !text.startsWith("{")) return;
  let data: Record<string, unknown>;
  try { data = JSON.parse(text); } catch { return; }
  const keys = Object.keys(data);
  // Reject duplicate keys, escaped keys, nested objects and ambiguous strings.
  if (text.includes("\\") || text.split(":").length !== keys.length + 1 ||
      keys.some(k => !/^[a-zA-Z_][\w.-]{0,40}$/.test(k) ||
        (data[k] !== null && typeof data[k] === "object"))) return;
  const {name, passed, required} = data;
  if (keys.every(k => ["name", "seconds", "passed", "required"].includes(k)) &&
      typeof name === "string" && /^[\w.-]{1,48}$/.test(name) &&
      typeof passed === "number" && typeof required === "number" &&
      Number.isSafeInteger(passed) && Number.isSafeInteger(required) &&
      required > 0 && passed >= 0 && passed <= required) {
    return name + (passed === required ? " прошёл все обязательные проверки." :
      " не прошёл все обязательные проверки.");
  }
  const missing = keys.filter(k => data[k] === null);
  if (missing.length && missing.length <= 4) {
    return "Нет данных по полям " + missing.join(", ") + " (null).";
  }
}

type WireMessage = {
  role?: string;
  tool_calls?: {id?: string, function?: {name?: string}}[];
  tool_call_id?: string;
  content?: unknown;
};

// Keep the Pi journal untouched. Associate results by ID within a single call group.
export function withObservations(messages: WireMessage[]): WireMessage[] {
  let result: WireMessage[] | undefined;
  const calls = new Map<string,string>();
  let remaining = 2048; // Characters across the entire request, oldest first for prefix stability.
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== "tool") {
      calls.clear();
      if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
        for (const call of m.tool_calls) {
          if (call?.id) calls.set(call.id, calls.has(call.id) ? "" : call.function?.name ?? "");
        }
      }
      continue;
    }
    const id = m.tool_call_id;
    if (!id) continue;
    const tool = calls.get(id);
    calls.delete(id);
    if (!tool || typeof m.content !== "string") continue;
    const note = observation(tool, m.content);
    if (!note) continue;
    const suffix = "\n[ASTRA] " + note;
    if (suffix.length > remaining) break;
    remaining -= suffix.length;
    result ??= messages.slice();
    result[i] = {...m, content: m.content + suffix};
  }
  return result ?? messages;
}

// Pure arithmetic for a user-supplied snapshot. No token count is inferred from text.
export function remainingOutput(window: number, input: number, limit: number, reasoning: number) {
  if ([window,input,limit,reasoning].some(n => !Number.isSafeInteger(n) || n < 0) || window === 0) return;
  return Math.max(0, Math.min(window - input, limit) - reasoning);
}

export default function astra(pi: ExtensionAPI) {
  const recover = process.env.ASTRA_RECOVERY !== "0";
  const observe = process.env.ASTRA_OBSERVATIONS !== "0";
  pi.registerCommand("astra", {
    description: "Состояние ASTRA или расчёт остатка по четырём числам — окно, вход, лимит генерации, размышление",
    handler: async (args, ctx) => {
      if (args.trim()) {
        const fields = args.trim().split(/\s+/);
        const [window, input, limit, reasoning] = fields.map(Number);
        const left = fields.length === 4 && fields.every(s => /^\d+$/.test(s))
          ? remainingOutput(window, input, limit, reasoning) : undefined;
        if (left === undefined) {
          ctx.ui.notify("Формат /astra <окно> <вход> <предел генерации> <потрачено на размышление>. Нужны целые неотрицательные числа и окно больше нуля.", "warning");
        } else {
          ctx.ui.notify("Максимум токенов для ответа по заданным данным — " + left, "info");
        }
        return;
      }
      if (!isTarget(ctx.model)) {
        ctx.ui.notify("ASTRA загружена. Автоматические функции доступны только для RentGPU Seppia.", "info");
        return;
      }
      const usage = ctx.getContextUsage();
      const left = usage?.tokens != null && ctx.model
        ? remainingOutput(usage.contextWindow, usage.tokens, ctx.model.maxTokens, 0) : undefined;
      ctx.ui.notify([
        "ASTRA · RentGPU Seppia",
        "Восстановление " + (recover ? "включено" : "отключено"),
        "Сводки " + (observe ? "включены" : "отключены"),
        "Место для ответа вместе с размышлением по оценке Pi — " + (left ?? "нет данных"),
      ].join("\n"), "info");
    },
  });
  if (!recover && !observe) return;
  const calls = new Set<string>();
  let state: "normal" | "requested" | "recovering" | "spent" = "normal";
  let eligible = false;
  let active = false;
  function reset() {
    active = false;
    state = "normal";
    eligible = false;
    calls.clear();
  }

  pi.on("before_agent_start", (event, ctx) => {
    reset();
    active = event.messageType === "user" && isTarget(ctx.model);
  });
  pi.on("agent_settled", reset);
  pi.on("session_shutdown", reset);
  pi.on("model_select", reset);

  pi.on("before_provider_request", (event, ctx) => {
    if (!active || !isTarget(ctx.model)) return;
    const body = event.payload as Record<string, unknown> & {
      max_tokens?: number;
      max_completion_tokens?: number;
      chat_template_kwargs?: {enable_thinking?: boolean};
    };
    eligible = false;
    if (body?.model !== modelId || !Array.isArray(body.messages)) return;
    const messages = observe ? withObservations(body.messages) : body.messages;
    const update = messages === body.messages ? undefined : {...body, messages};
    if (!recover) return update;
    const limits = [body.max_completion_tokens, body.max_tokens].filter(n => n != null);
    if (limits.length !== 1 || !Number.isSafeInteger(limits[0]) || limits[0] < 1024) return update;
    if (state === "requested") {
      state = "recovering";
      const field = body.max_completion_tokens != null ? "max_completion_tokens" : "max_tokens";
      return {
        ...body,
        messages,
        [field]: Math.min(limits[0], recoveryLimit),
        enable_thinking: false,
        reasoning_effort: "none",
        chat_template_kwargs: { ...body.chat_template_kwargs, enable_thinking: false },
      };
    }
    eligible = state === "normal" && body.enable_thinking !== false &&
      body.chat_template_kwargs?.enable_thinking !== false && body.reasoning_effort !== "none";
    return update;
  });

  pi.on("tool_call", (event, ctx) => {
    if (!recover || !active || !isTarget(ctx.model) || ["read","find","grep","ls"].includes(event.toolName)) return;
    const key = fingerprint(event.toolName, event.input);
    if (state === "recovering" && calls.has(key)) {
      return { block: true, reason: "ASTRA: эта операция уже запрашивалась. Проверь её результат до повтора." };
    }
    calls.add(key);
  });

  pi.on("turn_end", (event, ctx) => {
    if (!active || !isTarget(ctx.model)) return;
    if (state === "recovering") state = "spent";
    if (!eligible || state !== "normal" || !onlyThinking(event.message)) return;
    if (event.outcome !== "completed" || ctx.signal?.aborted || ctx.hasPendingMessages() ||
        event.continue || event.entries?.length !== 0 || event.toolResults?.length !== 0 ||
        !event.messageEntryId || event.context?.pendingMessages?.length !== 0) return;
    const messages = event.context.llmMessages;
    if (messages.at(-1)?.role !== "assistant" ||
        !["user", "toolResult"].includes(messages.at(-2)?.role ?? "")) return;
    // Remove only the failed response from the projection. No fake user message,
    // resubmission of tools, or replay of the preceding conversation as new input.
    state = "requested";
    return {
      entries: [
        { type: "context_edit", targetId: event.messageEntryId, replacement: null },
        { type: "custom", customType: "astra.recovery.v1", data: { targetId: event.messageEntryId } },
      ],
      continue: true,
    };
  });
}
