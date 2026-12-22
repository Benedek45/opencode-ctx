import type { CoreConfig, CacheModel, ToolClassConfig } from "../types/config.js";
/** Default cache model for opencode-go / DeepSeek (automatic-free, long TTL). */
export declare const CACHE_MODEL_DEEPSEEK: CacheModel;
/** Default cache model for Anthropic (explicit-paid, short TTL, breakpoint limit). */
export declare const CACHE_MODEL_ANTHROPIC: CacheModel;
/** Default cache model for OpenAI (automatic-free, medium TTL). */
export declare const CACHE_MODEL_OPENAI: CacheModel;
/**
 * Default tool class configurations.
 *
 * The measurements from twelve large sessions showed median user turns of
 * 4–12 provider requests, with a much longer tail. Keep 20 requests for
 * source inspection and debugging, and 8 for quickly stale search/listings.
 * Do not scale linearly by the mean: that would preserve too much of long loops.
 */
export declare const DEFAULT_TOOL_CLASSES: Record<string, ToolClassConfig>;
/**
 * Tools that are always protected from any automatic strategy.
 * These are meta-tools whose removal would corrupt the session.
 */
export declare const ALWAYS_PROTECTED_TOOLS: Set<string>;
/** Build the default CoreConfig for a session. */
export declare function buildDefaultConfig(sessionId: string): CoreConfig;
//# sourceMappingURL=defaults.d.ts.map