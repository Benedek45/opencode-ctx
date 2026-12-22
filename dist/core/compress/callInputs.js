// PolyForm Noncommercial License 1.0.0 — see LICENSE
// A committed compress/compress_message call repeats its whole summary in the
// tool input while the block already carries that text, so the model saw every
// summary twice. Projection replaces summary/description strings of successful
// calls with a pointer to the block. Calls that created no block keep their text
// until a later call commits (the model may still be retrying), then lose it too.
// Each rewrite depends only on the part and on whether a later commit exists, so
// it is byte-stable across re-feeds; the original stays in host history.
export const COMPRESS_TOOL_PATTERN = /(?:^|[._/-])compress(?:_message)?$/;
const COMMITTED_OUTPUT = /^Compressed \d+ /;
const BLOCK_LIST = /into block\(s\): ((?:b\d+)(?:, b\d+)*)/;
const NOT_STORED = "[omitted: this call did not create a block]";
function isCompressCall(part) {
    return COMPRESS_TOOL_PATTERN.test(part.tool);
}
/** True for a finished compress/compress_message call whose batch was committed. */
export function isCommittedCompressCall(part) {
    return isCompressCall(part) && part.status === "completed"
        && typeof part.output === "string" && COMMITTED_OUTPUT.test(part.output);
}
/** True for a finished compress/compress_message call that created no block. */
export function isUncommittedCompressCall(part) {
    return isCompressCall(part) && (part.status === "error"
        || (part.status === "completed" && !isCommittedCompressCall(part)));
}
/**
 * True for an assistant message that has reasoning and whose tool calls are all
 * committed compress calls. Its reasoning only chose what to summarize; the
 * blocks hold the result.
 */
export function isCommittedCompressTurn(message) {
    if (message.role !== "assistant" || message.isSummary)
        return false;
    let tools = 0;
    let reasoning = false;
    for (const part of message.parts) {
        if (part.type === "reasoning")
            reasoning = true;
        else if (part.type === "tool") {
            if (!isCommittedCompressCall(part))
                return false;
            tools++;
        }
    }
    return reasoning && tools > 0;
}
/**
 * IDs of committed-compress turns whose reasoning is left out of the projection.
 * Only turns before the latest user message qualify: providers can require the
 * reasoning of the tool loop still in progress (Anthropic thinking blocks).
 * `beforeUserId` holds the boundary at an earlier user message, so a new message
 * does not change turns that are already in the provider cache.
 */
export function elidedReasoningMessageIds(messages, beforeUserId) {
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role === "user" && !message.isSummary && !message.isManualReplacement && !message.id.startsWith("__")) {
            lastUser = i;
            break;
        }
    }
    const held = beforeUserId === undefined ? -1 : messages.findIndex(message => message.id === beforeUserId);
    if (held !== -1)
        lastUser = Math.min(lastUser, held);
    const result = new Set();
    for (let i = 0; i < lastUser; i++) {
        if (isCommittedCompressTurn(messages[i]))
            result.add(messages[i].id);
    }
    return result;
}
/** Call IDs of uncommitted compress calls followed by a committed one. */
export function supersededCompressCallIds(messages) {
    const result = new Set();
    const pending = [];
    for (const message of messages) {
        for (const part of message.parts) {
            if (part.type !== "tool" || !part.callId)
                continue;
            if (isCommittedCompressCall(part)) {
                for (const id of pending)
                    result.add(id);
                pending.length = 0;
            }
            else if (isUncommittedCompressCall(part)) {
                pending.push(part.callId);
            }
        }
    }
    return result;
}
function parseContent(content) {
    if (Array.isArray(content))
        return { items: content, encoded: false };
    if (typeof content !== "string")
        return undefined;
    try {
        const parsed = JSON.parse(content);
        return Array.isArray(parsed) ? { items: parsed, encoded: true } : undefined;
    }
    catch {
        return undefined;
    }
}
function replaceTexts(items, replacement) {
    let changed = false;
    const next = items.map((item, index) => {
        if (!item || typeof item !== "object" || Array.isArray(item))
            return item;
        const record = item;
        const copy = { ...record };
        let itemChanged = false;
        if (typeof record.summary === "string") {
            const text = replacement("summary", index);
            if (record.summary !== text) {
                copy.summary = text;
                itemChanged = true;
            }
        }
        if (Array.isArray(record.images)) {
            let imagesChanged = false;
            const images = record.images.map(image => {
                if (!image || typeof image !== "object" || Array.isArray(image))
                    return image;
                const entry = image;
                if (typeof entry.description !== "string")
                    return image;
                const text = replacement("image description", index);
                if (entry.description === text)
                    return image;
                imagesChanged = true;
                return { ...entry, description: text };
            });
            if (imagesChanged) {
                copy.images = images;
                itemChanged = true;
            }
        }
        if (!itemChanged)
            return item;
        changed = true;
        return copy;
    });
    return { items: next, changed };
}
/**
 * Return the part with summary and image-description text replaced, or the same
 * object when nothing changes. Committed calls point at their blocks; uncommitted
 * calls are rewritten only when `superseded` (a later call committed).
 */
export function elideCompressInput(part, superseded = false) {
    const committed = isCommittedCompressCall(part);
    if (!committed && !(superseded && isUncommittedCompressCall(part)))
        return part;
    const input = part.input;
    if (!input || typeof input !== "object" || Array.isArray(input))
        return part;
    const parsed = parseContent(input.content);
    if (!parsed)
        return part;
    const listed = committed ? BLOCK_LIST.exec(part.output ?? "")?.[1]?.split(", ") : undefined;
    const blockIds = listed && listed.length === parsed.items.length ? listed : undefined;
    const { items, changed } = replaceTexts(parsed.items, (kind, index) => {
        if (!committed)
            return NOT_STORED;
        const blockId = blockIds?.[index];
        return blockId ? `[${kind} stored in block ${blockId}]` : `[${kind} stored in a compression block]`;
    });
    if (!changed)
        return part;
    const content = parsed.encoded ? JSON.stringify(items) : items;
    return { ...part, input: { ...input, content } };
}
/** Committed-only form, kept for callers that have no message context. */
export function elideCommittedCompressInput(part) {
    return elideCompressInput(part, false);
}
//# sourceMappingURL=callInputs.js.map