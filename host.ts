import { bridgeRequestEnvelopeSchema, experimental_defineProviderBridge, modelListParamsSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_acpProviderBridge as acp } from "@get-bb/plugin-sdk/provider-bridge/acp";

export const experimental_providerBridge = experimental_defineProviderBridge({
  ...acp,
  handleLine(line) {
    let input: unknown;
    try { input = JSON.parse(line); } catch { return acp.handleLine(line); }
    const request = bridgeRequestEnvelopeSchema.safeParse(input);
    if (!request.success || request.data.method !== "model/list" || !modelListParamsSchema.safeParse(request.data.params).success) {
      return acp.handleLine(line);
    }
    const model = {
      // Freehand fixes the model at process launch. This ACP id skips session/set_model.
      id: "acp-default", model: "acp-default", displayName: "Qwen4 35B · RentGPU Fast",
      description: "Модель текущей аренды", reasoningDiscovery: "known", supportedReasoningEfforts: [],
      defaultReasoningEffort: "none", isDefault: true,
    };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.data.id, result: { models: [model], selectedOnlyModels: [] } }) + "\n");
  },
});
