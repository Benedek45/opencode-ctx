import type { NeutralMessage } from "../types/neutral.js";
type MessageIdentity = Pick<NeutralMessage, "id" | "role" | "isSummary" | "isManualReplacement">;
/** Synthetic entries and native checkpoint summaries do not represent requests. */
export declare function isRealAssistant(message: MessageIdentity): boolean;
export declare function isRealUser(message: MessageIdentity): boolean;
export {};
//# sourceMappingURL=requests.d.ts.map