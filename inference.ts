import { StringDecoder } from "node:string_decoder";
import { z } from "zod";

const count = z.number().int().nonnegative();
const tokenUsage = z.object({ prompt_tokens: count, completion_tokens: count.optional() });
const responseUsage = z.object({ usage: tokenUsage.optional(), error: z.unknown().optional() });
const maxTelemetryBytes = 2 * 1024 * 1024;

export const inferenceSchema = z.object({ requests: count, failed: count, reported: count, inputTokens: count, outputTokens: count,
  lastUsage: z.object({ inputTokens: count, outputTokens: count }).nullable(), firstSuccessAt: z.number().nonnegative().optional() });
export type Inference = z.infer<typeof inferenceSchema>;
export const emptyInference: Inference = { requests: 0, failed: 0, reported: 0, inputTokens: 0, outputTokens: 0, lastUsage: null };

export function usageReader(stream: boolean) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let data: string[] = [];
  let dataLength = 0;
  let skipped = false;
  let usage: Inference["lastUsage"] = null;
  let failed = false;

  function readPayload(payload: string) {
    try {
      const parsed = responseUsage.safeParse(JSON.parse(payload));
      if (!parsed.success) return;
      if (parsed.data.error != null) failed = true;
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
      return { usage, failed };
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
