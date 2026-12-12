import { z } from "zod";

export const longStrataContext = 1048576;
export const seppiaDflashProfile = "seppia-dflash2";
export const engineSchema = z.enum(["strata", "seppia", seppiaDflashProfile]);
export type EngineProfile = z.infer<typeof engineSchema>;
export const engineLabels: Record<EngineProfile, string> = {
  strata: "Strata · Wide‑64",
  seppia: "Seppia · эксперимент",
  [seppiaDflashProfile]: "Seppia · DFlash2",
};
export const contextWindows = [32768, 65536, 131072, 204800, 409600, longStrataContext] as const;
export const seppiaContextSchema = z.literal([204800, 409600, longStrataContext]);
export const agentLimits = [1, 2, 3] as const;
export const agentLimitSchema = z.literal(agentLimits);
export type AgentLimit = z.infer<typeof agentLimitSchema>;
export const defaultAgentLimit: AgentLimit = 3;
export const maxGenerationOutput = 98304;
export const generationSchema = z.object({
  context: z.literal(contextWindows),
  maxOutput: z.number().int().min(128).max(maxGenerationOutput),
  temperature: z.number().min(0).max(2).nullable(),
  dflash: z.boolean(),
  adaptive: z.boolean().optional(),
}).refine(value => value.maxOutput < value.context, { path: ["maxOutput"], message: "Лимит ответа должен быть меньше контекстного окна." });
export type Generation = z.infer<typeof generationSchema>;
export const defaultGeneration: Generation = { context: 204800, maxOutput: 8192, temperature: null, dflash: true };

export function supportsContext(engine: EngineProfile, context: Generation["context"]) {
  if (engine === seppiaDflashProfile) return seppiaContextSchema.safeParse(context).success;
  return engine === "strata" || context <= defaultGeneration.context;
}

export function withContext(options: Generation, context: Generation["context"]): Generation {
  return { ...options, context, maxOutput: options.maxOutput >= context ? 16384 : options.maxOutput };
}

export function profileGeneration(engine: EngineProfile, options: Generation, seppiaContext: z.infer<typeof seppiaContextSchema>): Generation {
  return engine === seppiaDflashProfile
    ? { ...withContext(options, seppiaContext), dflash: true }
    : options;
}

export function applyGeneration(body: unknown, options: Generation) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const updated = { ...body } as Record<string, unknown>;
  if (updated.temperature == null && options.temperature !== null) updated.temperature = options.temperature;
  if (updated.max_tokens == null && updated.max_completion_tokens == null) {
    updated.max_tokens = options.maxOutput;
  } else {
    for (const field of ["max_tokens", "max_completion_tokens"]) {
      const requested = updated[field];
      if (typeof requested === "number" && requested > options.maxOutput) updated[field] = options.maxOutput;
    }
  }
  if (updated.stream === true) {
    const streamOptions = updated.stream_options;
    if (streamOptions == null) updated.stream_options = { include_usage: true };
    else if (typeof streamOptions === "object" && !Array.isArray(streamOptions) && !("include_usage" in streamOptions)) {
      updated.stream_options = { ...streamOptions, include_usage: true };
    }
  }
  return updated;
}
