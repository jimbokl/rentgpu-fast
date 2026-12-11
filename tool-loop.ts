type ToolCall = { id: string; function?: { name?: string; arguments?: unknown } };
type Message = { role?: string; content?: unknown; tool_calls?: ToolCall[]; tool_call_id?: string };
type Step = { assistant: number; signature: string };

const replanAfter = 4;
const summarizeAfter = 8;
const periods = [1, 2];
const maxSteps = summarizeAfter * Math.max(...periods);

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
}

function argumentsValue(args: unknown): unknown {
  if (typeof args !== "string") return args;
  try { return JSON.parse(args); } catch { return args; }
}

function trailingSteps(messages: Message[]): Step[] {
  const steps: Step[] = [];
  let end = messages.length;
  while (end > 0 && steps.length < maxSteps) {
    let assistant = end - 1;
    while (assistant >= 0 && messages[assistant]?.role === "tool") assistant--;
    const message = messages[assistant];
    if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)
        || message.tool_calls.length !== end - assistant - 1 || end === assistant + 1) break;
    const calls = new Map(message.tool_calls.flatMap(call => call?.id ? [[call.id, call.function]] : []));
    const group: Step[] = [];
    for (let result = end - 1; result > assistant; result--) {
      const { tool_call_id, content } = messages[result];
      if (!tool_call_id) break;
      const fn = calls.get(tool_call_id);
      if (!fn?.name || fn.arguments === undefined || content === undefined) break;
      calls.delete(tool_call_id);
      group.push({ assistant, signature: canonical([fn.name, argumentsValue(fn.arguments), content]) });
    }
    if (group.length !== message.tool_calls.length) break;
    for (const step of group) steps.push(step);
    end = assistant;
  }
  return steps;
}

function repeats(steps: Step[], period: number, count: number) {
  if (steps.length < period * count) return false;
  for (let i = period; i < period * count; i++) {
    if (steps[i].assistant === steps[i - period].assistant || steps[i].signature !== steps[i - period].signature) return false;
  }
  return true;
}

export function recoverToolLoop(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const request = body as { messages?: Message[]; tools?: unknown; tool_choice?: unknown };
  if (!Array.isArray(request.tools) || !request.tools.length || (request.tool_choice != null && request.tool_choice !== "auto")
      || !Array.isArray(request.messages)) return body;

  const last = request.messages.at(-1);
  if (last?.role !== "tool" || !(typeof last.content === "string" || Array.isArray(last.content))) return body;
  const steps = trailingSteps(request.messages);
  const period = periods.find(value => repeats(steps, value, replanAfter));
  if (period === undefined) return body;

  const summarize = repeats(steps, period, summarizeAfter);
  const notice = summarize
    ? "[RentGPU Fast] These tool calls still return the same results. Report what you completed, what remains blocked, and the next concrete action. Keep the original task in view."
    : "[RentGPU Fast] The same tool calls returned unchanged results several times. Continue the original task using a different action or materially different arguments. If waiting for a background job, use one bounded wait and then check its status.";
  const content = typeof last.content === "string"
    ? `${last.content}\n\n${notice}`
    : [...last.content, { type: "text", text: notice }];
  return {
    ...request,
    ...(summarize && { tool_choice: "none" }),
    messages: [...request.messages.slice(0, -1), { ...last, content }],
  };
}
