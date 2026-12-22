// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Fingerprints of a delivered prompt, so the health monitor can see whether
// messages that were already sent changed between two requests.
import { createHash } from "node:crypto";
const digest = (text) => createHash("sha1").update(text).digest("base64");
/** Raw bytes would serialize as one entry per byte; their size is enough here. */
const withoutBytes = (_key, value) => ArrayBuffer.isView(value) ? `bytes:${value.byteLength}` : value;
export function promptDigests(messages, head) {
    return {
        turn: [...messages].reverse().find(message => message.role === "user" && message.id)?.id,
        head: digest(head.join("\n")),
        messages: messages.map(message => digest(JSON.stringify([message.role, message.content], withoutBytes))),
    };
}
//# sourceMappingURL=prompt-digest.js.map