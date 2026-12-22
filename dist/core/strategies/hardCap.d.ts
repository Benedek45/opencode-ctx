import type { NeutralMessage } from "../../types/neutral.js";
import type { CoreConfig } from "../../types/config.js";
import type { CoreState } from "../../types/state.js";
import type { Tokenizer } from "../../services/tokenizer.js";
import { type OffloadRequest } from "./observationMask.js";
/**
 * Share of the cap a firing pass reduces the context to. With the default 92%
 * cap this is about 78% of the window, below the safety nudge, so the model is
 * asked to compress before the cap can fire again.
 */
export declare const HARD_CAP_RELEASE_RATIO = 0.85;
/** Result of the hard-cap pass. */
export interface HardCapResult {
    messages: NeutralMessage[];
    /** Tokens reclaimed by this pass (Phase 1 mask/offload + Phase 2 drops). */
    tokensSaved: number;
    /** Number of whole messages dropped in Phase 2. */
    droppedCount: number;
    /** Offload write requests (from Phase 1) the adapter must persist. */
    offloadRequests: OffloadRequest[];
    /** Whether the hard cap actually did anything. */
    fired: boolean;
    /** Total projected tokens including the measured system prompt. */
    remainingTokens: number;
    /** False when protected/recent content alone cannot fit below the cap. */
    underCap: boolean;
}
/**
 * Force context under config.hardCap. No-op unless the estimated context exceeds
 * the cap, so on roomy windows (the common case) this never touches anything.
 */
export declare function runHardCap(messages: NeutralMessage[], currentTurn: number, config: CoreConfig, state: CoreState, workspaceDir: string, tokenizer?: Tokenizer, nowMs?: number, 
/** Exact pre-mask originals, so required protected content is never digested from placeholders. */
sourceMessages?: NeutralMessage[], 
/**
 * "resume" finishes a cut whose spans were just committed as blocks: mask down
 * to the release level even below the cap, but remove further spans only above
 * it. "continue" follows a step that already rewrote the prompt because the cap
 * was reached: free space down to the release level in the same rewrite.
 */
pass?: "start" | "resume" | "continue"): HardCapResult;
//# sourceMappingURL=hardCap.d.ts.map