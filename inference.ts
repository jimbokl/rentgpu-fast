import { StringDecoder } from "node:string_decoder";
import { z } from "zod";

const count = z.number().int().nonnegative();
const tokenUsage = z.object({ prompt_tokens: count, completion_tokens: count.optional() });
const llamaTimings = z.object({
  predicted_n: count.positive(), predicted_per_second: z.number().nonnegative(),
  prompt_ms: z.number().nonnegative(), cache_n: count.optional(),
});
const responseUsage = z.object({ usage: tokenUsage.optional(), error: z.unknown().optional(), timings: z.unknown().optional() });
const chatDelta = z.object({
  content: z.string().nullish(), reasoning: z.string().nullish(), reasoning_content: z.string().nullish(),
  tool_calls: z.array(z.unknown()).nullish(), function_call: z.unknown().optional(),
});
const streamOutput = z.object({
  choices: z.array(z.object({ text: z.string().nullish(), delta: chatDelta.nullish() })).optional(),
  type: z.string().optional(), delta: z.string().optional(),
});
const responseTextEvents = new Set([
  "response.output_text.delta", "response.function_call_arguments.delta",
  "response.reasoning_text.delta", "response.reasoning_summary_text.delta",
]);
const maxTelemetryBytes = 2 * 1024 * 1024;

export const inferenceSchema = z.object({ requests: count, failed: count, reported: count, inputTokens: count, outputTokens: count,
  lastUsage: z.object({ inputTokens: count, outputTokens: count }).nullable(), firstSuccessAt: z.number().nonnegative().optional() });
export type Inference = z.infer<typeof inferenceSchema>;
export const emptyInference: Inference = { requests: 0, failed: 0, reported: 0, inputTokens: 0, outputTokens: 0, lastUsage: null };
export const requestActivitySchema = z.object({
  queued: count, streaming: count, paused: count, oldestRequestAt: z.number().nonnegative().nullable(),
  availableMiB: count.optional(), memoryMode: z.enum(["normal", "serial", "pause"]).optional(),
});

// The probe is optional on older rentals. Never interpret a missing line as zero.
export function readHostMemory(stdout: string): number | undefined {
  const value = /^available_mib=([0-9]{1,10})$/m.exec(stdout);
  return value ? Number(value[1]) : undefined;
}

export function usageReader(stream: boolean, onOutput?: () => void) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let data: string[] = [];
  let dataLength = 0;
  let skipped = false;
  let usage: Inference["lastUsage"] = null;
  let failed = false;
  let timings: z.infer<typeof llamaTimings> | undefined;

  function readPayload(payload: string) {
    try {
      const json: unknown = JSON.parse(payload);
      if (stream && onOutput) {
        const output = streamOutput.safeParse(json).data;
        if (output?.choices?.some(({ text, delta }) => Boolean(text || delta?.content || delta?.reasoning
          || delta?.reasoning_content || delta?.tool_calls?.length || delta?.function_call))
          || (output?.delta && responseTextEvents.has(output.type ?? ""))) onOutput();
      }
      const parsed = responseUsage.safeParse(json);
      if (!parsed.success) return;
      if (parsed.data.error != null) failed = true;
      if (parsed.data.timings) timings = llamaTimings.safeParse(parsed.data.timings).data;
      const value = parsed.data.usage;
      if (value) usage = { inputTokens: value.prompt_tokens, outputTokens: value.completion_tokens ?? 0 };
    } catch { /* Upstream can return non-JSON data and SSE control messages. */ }
  }

  function consumeLine(line: string) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === "") {
      if (data.length && !skipped) readPayload(data.join("\n"));
      data = [];
      dataLength = 0;
      skipped = false;
    } else if (line.startsWith("data:") && !skipped) {
      const value = line.slice(line[5] === " " ? 6 : 5);
      dataLength += value.length + 1;
      if (dataLength <= maxTelemetryBytes) data.push(value);
      else skipped = true;
    }
  }

  return {
    write(chunk: Buffer) {
      if (!stream && skipped) return;
      pending += decoder.write(chunk);
      if (stream) {
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) consumeLine(line);
      }
      if (pending.length > maxTelemetryBytes) {
        pending = "";
        skipped = true;
      }
    },
    finish() {
      pending += decoder.end();
      if (stream) { consumeLine(pending); consumeLine(""); }
      else if (!skipped) readPayload(pending);
      return { usage, failed, ...(timings && { timings }) };
    },
  };
}

export const gpuSchema = z.object({ sampledAt: z.number(), powerW: z.number().nullable(),
  usedMiB: z.number().nullable(), totalMiB: z.number().nullable(), utilization: z.number().nullable(), temperature: z.number().nullable(),
  energyWh: z.number().nonnegative(), coveredSeconds: z.number().nonnegative() });
export type Gpu = z.infer<typeof gpuSchema>;

export function readGpu(csv: string, previous: Gpu | null, sampledAt: number): Gpu | null {
  const fields = csv.trim().split(",");
  if (fields.length !== 5) return null;
  const values = fields.map(field => {
    const value = field.trim();
    const number = Number(value);
    return value !== "" && Number.isFinite(number) && number >= 0 ? number : null;
  });
  const [powerW, usedMiB, totalMiB, utilization, temperature] = values;
  if (values.every(value => value === null)) return null;
  const elapsed = previous ? (sampledAt - previous.sampledAt) / 1000 : 0;
  const covered = previous && previous.powerW !== null && powerW !== null && elapsed > 0 && elapsed <= 25 ? elapsed : 0;
  const energyWh = (previous?.energyWh ?? 0) + covered * ((previous?.powerW ?? 0) + (powerW ?? 0)) / 7200;
  return { sampledAt, powerW, usedMiB, totalMiB, utilization, temperature, energyWh, coveredSeconds: (previous?.coveredSeconds ?? 0) + covered };
}
