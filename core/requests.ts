// PolyForm Noncommercial License 1.0.0 — see LICENSE

import type { NeutralMessage } from "../types/neutral.js";

type MessageIdentity = Pick<NeutralMessage, "id" | "role" | "isSummary" | "isManualReplacement">;

/** Synthetic entries and native checkpoint summaries do not represent requests. */
export function isRealAssistant(message: MessageIdentity): boolean {
  return message.role === "assistant" && !message.id.startsWith("__")
    && !message.isSummary && !message.isManualReplacement;
}

export function isRealUser(message: MessageIdentity): boolean {
  return message.role === "user" && !message.id.startsWith("__")
    && !message.isSummary && !message.isManualReplacement;
}
