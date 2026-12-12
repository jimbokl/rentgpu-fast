import { z } from "zod";

export const longStrataContext = 1048576;
export const seppiaDflashProfile = "seppia-dflash2";
export const rosettaProfile = "rosetta";
export const rosettaModelId = "rosetta-inkling2-mini-q5-k-m";
export const engineSchema = z.enum(["strata", "seppia", seppiaDflashProfile, rosettaProfile]);
export type EngineProfile = z.infer<typeof engineSchema>;
export const engineLabels: Record<EngineProfile, string> = {
  rosetta: "Rosetta · Inkling-2-Mini Q5",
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
export const maxReasoningBudget = 65536;
export const reasoningEffortSchema = z.enum(["off", "low", "high", "xhigh"]);
export const generationSchema = z.object({
  context: z.literal(contextWindows),
  maxOutput: z.number().int().min(128).max(maxGenerationOutput),
  temperature: z.number().min(0).max(2).nullable(),
  dflash: z.boolean(),
  adaptive: z.boolean().optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  reasoningBudget: z.number().int().min(1).max(maxReasoningBudget).optional(),
}).refine(value => value.maxOutput < value.context, { path: ["maxOutput"], message: "Лимит ответа должен быть меньше контекстного окна." });
export type Generation = z.infer<typeof generationSchema>;
export const defaultGeneration: Generation = { context: 204800, maxOutput: 8192, temperature: null, dflash: true };

// Pre-S4 installs persisted an explicit budget without an adaptive flag.
export const adaptiveEnabled = (options: Generation) =>
  options.adaptive ?? (options.reasoningBudget == null && options.reasoningEffort == null);

export const rosettaGeneration = { context: 32768, maxOutput: 8192, temperature: 0, dflash: false } as const;

export function supportsContext(engine: EngineProfile, context: Generation["context"]) {
  if (engine === rosettaProfile) return context === rosettaGeneration.context;
  if (engine === seppiaDflashProfile) return seppiaContextSchema.safeParse(context).success;
  return engine === "strata" || context <= defaultGeneration.context;
}

export function withContext(options: Generation, context: Generation["context"]): Generation {
  return { ...options, context, maxOutput: options.maxOutput >= context ? 16384 : options.maxOutput };
}

export function profileGeneration(engine: EngineProfile, options: Generation, seppiaContext: z.infer<typeof seppiaContextSchema>): Generation {
  if (engine === rosettaProfile) return { ...rosettaGeneration };
  return engine === seppiaDflashProfile
    ? { ...withContext(options, seppiaContext), dflash: true }
    : options;
}

export function applyGeneration(body: unknown, options: Generation, engine: EngineProfile = "strata") {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const updated = { ...body } as Record<string, unknown>;
  if (updated.temperature == null && options.temperature !== null) updated.temperature = options.temperature;
  if (engine === rosettaProfile) {
    updated.model = rosettaModelId;
    // Dedicated text profile. Do not send Pi's tools or Seppia parameters to llama.cpp.
    for (const key of ["tools", "tool_choice", "parallel_tool_calls", "reasoning_effort", "enable_thinking", "thinking_budget_tokens", "chat_template_kwargs"]) delete updated[key];
    updated.chat_template_kwargs = { reasoning_effort: 0.95 };
  }
  if (engine === "seppia" || (engine === seppiaDflashProfile && !adaptiveEnabled(options))) {
    const kwargs = updated.chat_template_kwargs;
    const template = kwargs && typeof kwargs === "object" && !Array.isArray(kwargs) ? kwargs as Record<string, unknown> : {};
    const effort = updated.reasoning_effort ?? template.reasoning_effort;
    const disabled = options.reasoningEffort === "off" || updated.enable_thinking === false ||
      template.enable_thinking === false || effort === "off" || effort === "none";
    if (disabled || options.reasoningEffort != null) {
      updated.enable_thinking = !disabled;
      updated.reasoning_effort = disabled ? "none" : options.reasoningEffort;
      if (template === kwargs) updated.chat_template_kwargs = { ...template, enable_thinking: !disabled, reasoning_effort: updated.reasoning_effort };
    }
    if (!disabled && engine === seppiaDflashProfile && options.reasoningBudget != null) {
      const requested = updated.thinking_budget_tokens;
      updated.thinking_budget_tokens = typeof requested === "number" && requested > 0
        ? Math.min(requested, options.reasoningBudget) : options.reasoningBudget;
    }
  }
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
