type ItemEvent =
  | { type: "item/started" | "item/completed"; createdAt: number; data: { item: { id: string; type: string; command?: string } } }
  | { type: "turn/completed" };

export function pendingCommand(events: readonly ItemEvent[]) {
  const completed = new Set<string>();
  for (const event of events) {
    if (event.type === "turn/completed") break;
    const item = event.data.item;
    if (event.type === "item/completed") completed.add(item.id);
    else if (item.type === "commandExecution" && !completed.has(item.id)) {
      const duration = Number(/^\s*sleep\s+(\d{1,6})(?=\s|[;&]|$)/.exec(item.command ?? "")?.[1] ?? 0);
      return { startedAt: event.createdAt, waitUntil: duration > 0 ? event.createdAt + duration * 1000 : null };
    }
  }
  return null;
}
