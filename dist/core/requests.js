// PolyForm Noncommercial License 1.0.0 — see LICENSE
/** Synthetic entries and native checkpoint summaries do not represent requests. */
export function isRealAssistant(message) {
    return message.role === "assistant" && !message.id.startsWith("__")
        && !message.isSummary && !message.isManualReplacement;
}
export function isRealUser(message) {
    return message.role === "user" && !message.id.startsWith("__")
        && !message.isSummary && !message.isManualReplacement;
}
//# sourceMappingURL=requests.js.map