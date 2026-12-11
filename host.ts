import { bridgeRequestEnvelopeSchema, experimental_defineProviderBridge, modelListParamsSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_acpProviderBridge as acp } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { z } from "zod";

const launchOptions = z.object({ acpLaunchSpec: z.object({ command: z.string() }) });

export const experimental_providerBridge = experimental_defineProviderBridge({
  ...acp,
  handleLine(line) {
    let input: unknown;
    try { input = JSON.parse(line); } catch { return acp.handleLine(line); }
    const request = bridgeRequestEnvelopeSchema.safeParse(input);
    if (!request.success || request.data.method !== "model/list") {
      return acp.handleLine(line);
    }
    const params = modelListParamsSchema.safeParse(request.data.params);
    if (!params.success) {
      return acp.handleLine(line);
    }
    const command = launchOptions.safeParse(params.data.providerOptions).data?.acpLaunchSpec.command;
    const name = params.data.providerId === "rentgpu-opencode" || command?.endsWith("/opencode") ? "OpenCode"
      : params.data.providerId === "rentgpu-freehand" || command?.endsWith("/freehand") ? "Freehand" : null;
    const model = {
      // The dedicated agent config already selects Qwen4.
      id: "acp-default", model: "acp-default", displayName: name ? `Qwen4 35B · ${name}` : "Qwen4 35B",
      description: "Модель текущей аренды", reasoningDiscovery: "known", supportedReasoningEfforts: [],
      defaultReasoningEffort: "none", isDefault: true,
    };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.data.id, result: { models: [model], selectedOnlyModels: [] } }) + "\n");
  },
});
