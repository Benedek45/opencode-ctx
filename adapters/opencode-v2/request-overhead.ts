// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Text OpenCode sends with every request that never becomes a host entry:
// id-less messages (instruction, catalog, skill and date notices) and tool schemas.
import type { V2Message } from "./map.js";

/**
 * Texts of messages `contextToHost` passes through unmanaged. Tool messages are
 * skipped: they are id-less too, but belong to the assistant entry they answer.
 * `trimmed` holds the remaining text of notices that lost outdated sections.
 */
export function unmanagedMessageTexts(
  messages: ReadonlyArray<V2Message>,
  trimmed: ReadonlyMap<number, string> = new Map(),
): string[] {
  return messages.flatMap((message, index) => {
    if (!message || message.role === "tool" || !Array.isArray(message.content)) return [];
    const managed = typeof message.id === "string" && message.id.trim().length > 0
      && (message.role === "user" || message.role === "assistant");
    if (managed) return [];
    const text = trimmed.get(index) ?? message.content
      .map(part => (typeof part.text === "string" ? part.text : ""))
      .filter(value => value.length > 0)
      .join("\n");
    return text ? [text] : [];
  });
}

/** One countable text per tool definition: name, description and input schema. */
export function toolSchemaTexts(tools: Readonly<Record<string, unknown>> | undefined): string[] {
  return Object.entries(tools ?? {}).map(([name, definition]) => {
    const tool = (definition ?? {}) as { description?: unknown; input?: unknown };
    let schema = "";
    try {
      schema = JSON.stringify(tool.input) ?? "";
    } catch {
      /* a schema that cannot be serialized is left out of the estimate */
    }
    return [name, typeof tool.description === "string" ? tool.description : "", schema]
      .filter(text => text.length > 0).join("\n");
  });
}
