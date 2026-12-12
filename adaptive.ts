// Only the S4 runtime implements thinking_budget_tokens. Keep the system
// prefix stable across turns so that Seppia can restore parked conversations.
const editHint = "For localized file changes, use edit with the smallest unique exact match. Preserve unrelated lines, indentation and line endings. Read missing or stale context first. If ambiguous, inspect more context. Follow explicit user instructions and run requested checks.";
const simpleEdit = /^(?:замени|переименуй|исправь опечатку|replace|rename|fix typo)\s/iu;
const complex = /архитектур|рефактор|анализ|безопас|объясни|почему|refactor|security|explain|review|think|xhigh|подумай|миграци|migration/iu;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function adaptChat(body: unknown, busy: boolean) {
  if (!object(body) || !Array.isArray(body.messages)) return body;
  const messages = body.messages.slice();
  let user = messages.length - 1;
  while (user >= 0 && messages[user]?.role !== "user") user--;
  if (user < 0) return body;
  const content = messages[user].content;
  const prompt = typeof content === "string" ? content.trim()
    : Array.isArray(content) && content.length === 1 && content[0]?.type === "text" &&
        typeof content[0].text === "string" ? content[0].text.trim() : "";
  const edit = Array.isArray(body.tools) && body.tools.some(t => t?.function?.name === "edit");
  if (edit) {
    const first = messages[0];
    if (first?.role === "system" && typeof first.content === "string") {
      if (!first.content.includes(editHint)) messages[0] = { ...first, content: first.content + "\n" + editHint };
    } else if (first?.role === "user") messages.unshift({ role: "system", content: editHint });
  }
  const kwargs = object(body.chat_template_kwargs) ? body.chat_template_kwargs : {};
  const effort = body.reasoning_effort ?? kwargs.reasoning_effort;
  const result: Record<string, unknown> = { ...body, messages };
  if (body.enable_thinking === false || kwargs.enable_thinking === false || effort === "none" || effort === "off") return result;

  const deep = effort === "xhigh" || /(?:^|\s)xhigh(?:\s|$)/i.test(prompt);
  const failed = body.messages.slice(user + 1).some(m => m?.role === "tool" &&
    (m.isError === true || m.is_error === true || typeof m.content !== "string" ||
      /error|failed|ambiguous|ошиб|не удалось|could not find the exact text in |found \d+ occurrences[\s\S]*text must be unique/i.test(m.content)));
  const fast = edit && !failed && !deep && effort == null && body.enable_thinking == null &&
    kwargs.enable_thinking == null && body.thinking_budget_tokens == null &&
    prompt.length < 700 && simpleEdit.test(prompt) && /\.[a-z0-9]{1,8}(?:\s|$|[.,:)'"])/i.test(prompt) && !complex.test(prompt);
  result.enable_thinking = !fast;
  result.reasoning_effort = fast ? "none" : effort ?? "xhigh";
  if (object(body.chat_template_kwargs)) result.chat_template_kwargs = { ...kwargs, enable_thinking: !fast };
  if (!fast) {
    const limit = deep ? 8192 : busy ? 1024 : 3072;
    const requested = body.thinking_budget_tokens;
    if (requested == null || typeof requested === "number") {
      result.thinking_budget_tokens = Math.min(requested ?? limit, limit);
    }
  }
  return result;
}
