import type { NeutralMessage } from "../../types/neutral.js";
import type { CoreConfig } from "../../types/config.js";
import type { CoreState } from "../../types/state.js";
import type { Tokenizer } from "../../services/tokenizer.js";
import { type CompressionRequest } from "./transaction.js";
export declare const EMERGENCY_USER_LIMIT = 32768;
export declare const EMERGENCY_INVENTORY_LIMIT = 8192;
export declare const EMERGENCY_RESOURCE_LIMIT = 64;
export declare const EMERGENCY_GAP_PREFIX = "__ctx_emergency_gap_";
type EmergencyRequest = CompressionRequest & {
    summary: string;
};
export declare function buildEmergencyDigest(messages: NeutralMessage[], config: CoreConfig, tokenizer: Tokenizer): string;
/** Maximal exact runs; never absorb intervening kept/covered/protected work. */
export declare function emergencyRequests(messages: NeutralMessage[], state: CoreState, config: CoreConfig, tokenizer: Tokenizer, options?: {
    deferSilent?: boolean;
}): EmergencyRequest[];
/** Budget pending digests, not only their shorter failure notices. This lets
 * legacy conversion and either cap pass select enough work before the archive
 * transaction, rather than discovering the digest overhead after committing. */
export declare function emergencyDigestReserve(source: NeutralMessage[], projection: NeutralMessage[], state: CoreState, config: CoreConfig, tokenizer: Tokenizer): number;
/**
 * A removal made by this version is never silent, including outside the
 * pipeline: until its block commits, a notice marks the hidden run. Messages an
 * older version dropped silently stay as they were until their conversion
 * commits; announcing them first would rewrite the prompt twice.
 */
export declare function withEmergencyGapNotices(messages: NeutralMessage[], state: CoreState): NeutralMessage[];
export declare function emergencyBlockStats(state: CoreState): {
    count: number;
    sourceTokens: number;
};
export {};
//# sourceMappingURL=emergency.d.ts.map