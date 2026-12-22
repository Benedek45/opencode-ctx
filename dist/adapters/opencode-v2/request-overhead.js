/**
 * Texts of messages `contextToHost` passes through unmanaged. Tool messages are
 * skipped: they are id-less too, but belong to the assistant entry they answer.
 * `trimmed` holds the remaining text of notices that lost outdated sections.
 */
export function unmanagedMessageTexts(messages, trimmed = new Map()) {
    return messages.flatMap((message, index) => {
        if (!message || message.role === "tool" || !Array.isArray(message.content))
            return [];
        const managed = typeof message.id === "string" && message.id.trim().length > 0
            && (message.role === "user" || message.role === "assistant");
        if (managed)
            return [];
        const text = trimmed.get(index) ?? message.content
            .map(part => (typeof part.text === "string" ? part.text : ""))
            .filter(value => value.length > 0)
            .join("\n");
        return text ? [text] : [];
    });
}
/** One countable text per tool definition: name, description and input schema. */
export function toolSchemaTexts(tools) {
    return Object.entries(tools ?? {}).map(([name, definition]) => {
        const tool = (definition ?? {});
        let schema = "";
        try {
            schema = JSON.stringify(tool.input) ?? "";
        }
        catch {
            /* a schema that cannot be serialized is left out of the estimate */
        }
        return [name, typeof tool.description === "string" ? tool.description : "", schema]
            .filter(text => text.length > 0).join("\n");
    });
}
//# sourceMappingURL=request-overhead.js.map