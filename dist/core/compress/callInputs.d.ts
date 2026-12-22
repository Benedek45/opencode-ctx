import type { NeutralMessage, ToolPart } from "../../types/neutral.js";
export declare const COMPRESS_TOOL_PATTERN: RegExp;
/** True for a finished compress/compress_message call whose batch was committed. */
export declare function isCommittedCompressCall(part: ToolPart): boolean;
/** True for a finished compress/compress_message call that created no block. */
export declare function isUncommittedCompressCall(part: ToolPart): boolean;
/**
 * True for an assistant message that has reasoning and whose tool calls are all
 * committed compress calls. Its reasoning only chose what to summarize; the
 * blocks hold the result.
 */
export declare function isCommittedCompressTurn(message: NeutralMessage): boolean;
/**
 * IDs of committed-compress turns whose reasoning is left out of the projection.
 * Only turns before the latest user message qualify: providers can require the
 * reasoning of the tool loop still in progress (Anthropic thinking blocks).
 * `beforeUserId` holds the boundary at an earlier user message, so a new message
 * does not change turns that are already in the provider cache.
 */
export declare function elidedReasoningMessageIds(messages: readonly NeutralMessage[], beforeUserId?: string): Set<string>;
/** Call IDs of uncommitted compress calls followed by a committed one. */
export declare function supersededCompressCallIds(messages: NeutralMessage[]): Set<string>;
/**
 * Return the part with summary and image-description text replaced, or the same
 * object when nothing changes. Committed calls point at their blocks; uncommitted
 * calls are rewritten only when `superseded` (a later call committed).
 */
export declare function elideCompressInput(part: ToolPart, superseded?: boolean): ToolPart;
/** Committed-only form, kept for callers that have no message context. */
export declare function elideCommittedCompressInput(part: ToolPart): ToolPart;
//# sourceMappingURL=callInputs.d.ts.map