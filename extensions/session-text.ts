/**
 * Find the text of the most recent assistant message in the session branch.
 */
export interface BranchEntryLike {
  type: string;
  message?: {
    role?: string;
    content?: unknown;
  };
}

/** Extract plain text from an assistant message content array. */
export function messageText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

/** Walk the branch backwards and return the last non-empty assistant message text. */
export function lastAssistantText(entries: BranchEntryLike[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (!message || message.role !== "assistant") continue;
    const text = messageText(message.content);
    if (text) return text;
  }
  return undefined;
}