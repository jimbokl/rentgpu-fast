type ToolCall = { id: string; function?: { name?: string; arguments?: unknown } };
type Message = { role?: string; name?: string; content?: unknown; tool_calls?: ToolCall[]; tool_call_id?: string };
type Step = { assistant: number; signature: string };

const replanAfter = 4;
const strongRecoveryAfter = 8;
const periods = [1, 2, 3, 4];
const maxSteps = strongRecoveryAfter * Math.max(...periods);

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
}

function argumentsValue(args: unknown): unknown {
  if (typeof args !== "string") return args;
  try { return JSON.parse(args); } catch { return args; }
}

function progress(message: Message) {
  if (message?.role !== "user") return;
  const text = Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === "text"
    ? message.content[0].text : message.content;
  if (typeof text !== "string" || text.length > 1024) return;
  if (message.name === "rengine_progress") {
    try {
      const event = JSON.parse(text);
      if (typeof event?.turn === "string" && event.turn.length > 0 && event.turn.length <= 128 &&
          Number.isSafeInteger(event.step) && event.step >= 0 && Object.keys(event).length === 2)
        return { turn: event.turn as string, step: event.step as number, marked: true };
    } catch { /* Treat malformed markers as ordinary user input. */ }
    return;
  }
  // An unmarked progress counter only permits a hint, never a forced handoff.
  const counter = !message.name && /^(step|шаг)\s*[:#]\s*(\d{1,12})$/iu.exec(text.trim());
  if (counter) return { turn: counter[1].toLowerCase(), step: Number(counter[2]), marked: false };
}

function trailingSteps(messages: Message[]) {
  const steps: Step[] = [];
  let end = messages.length;
  let newer: ReturnType<typeof progress>;
  let lastTool = -1;
  while (end > 0 && steps.length < maxSteps) {
    if (messages[end - 1]?.role === "user") {
      const mark = progress(messages[end - 1]);
      if (!mark || (newer && (mark.turn !== newer.turn || mark.marked !== newer.marked || mark.step >= newer.step))) break;
      newer = mark;
      end--;
    }
    if (messages[end - 1]?.role !== "tool") break;
    if (lastTool < 0) lastTool = end - 1;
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
  return { steps, lastTool, advisory: newer?.marked === false };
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

  const { steps, lastTool, advisory } = trailingSteps(request.messages);
  const last = request.messages[lastTool];
  if (last?.role !== "tool" || !(typeof last.content === "string" || Array.isArray(last.content))) return body;
  const period = periods.find(value => repeats(steps, value, replanAfter));
  if (period === undefined) return body;

  const persistent = !advisory && repeats(steps, period, strongRecoveryAfter);
  const notice = persistent
    ? "[RentGPU Fast recovery] The same calls have repeated for eight rounds. Continue the original task with a materially different tool action or different arguments. Use the existing evidence, verify the result, and preserve the user's constraints. Do not finish by repeating the same call or merely describing a plan."
    : "[RentGPU Fast] The same tool calls returned unchanged results several times. Continue the original task using a different action or materially different arguments. If waiting for a background job, use one bounded wait and then check its status.";
  const content = typeof last.content === "string"
    ? `${last.content}\n\n${notice}`
    : [...last.content, { type: "text", text: notice }];
  return {
    ...request,
    messages: request.messages.map((message, index) => index === lastTool ? { ...last, content } : message),
  };
}
