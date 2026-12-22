// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Default configuration values for the context-manager-core.
/** Default cache model for opencode-go / DeepSeek (automatic-free, long TTL). */
export const CACHE_MODEL_DEEPSEEK = {
    type: "automatic-free",
    R: 50,
    effectiveTtlSeconds: 3600,
};
/** Default cache model for Anthropic (explicit-paid, short TTL, breakpoint limit). */
export const CACHE_MODEL_ANTHROPIC = {
    type: "explicit-paid",
    R: 10,
    effectiveTtlSeconds: 300,
    minCacheableTokens: 1024,
    breakpointLimit: 4,
};
/** Default cache model for OpenAI (automatic-free, medium TTL). */
export const CACHE_MODEL_OPENAI = {
    type: "automatic-free",
    R: 5,
    effectiveTtlSeconds: 600,
};
/**
 * Default tool class configurations.
 *
 * The measurements from twelve large sessions showed median user turns of
 * 4–12 provider requests, with a much longer tail. Keep 20 requests for
 * source inspection and debugging, and 8 for quickly stale search/listings.
 * Do not scale linearly by the mean: that would preserve too much of long loops.
 */
export const DEFAULT_TOOL_CLASSES = {
    // Stateless, re-fetchable
    read: { stateless: true, retentionTurns: 20 },
    webfetch: { stateless: true, retentionTurns: 20 },
    websearch: { stateless: true, retentionTurns: 20 },
    glob: { stateless: true, retentionTurns: 8 },
    list: { stateless: true, retentionTurns: 8 },
    grep: { stateless: true, retentionTurns: 8 },
    // Stateful, not re-fetchable
    bash: { stateless: false, retentionTurns: 20 },
    execute: { stateless: false, retentionTurns: 20 },
    shell: { stateless: false, retentionTurns: 20 },
    run_tests: { stateless: false, retentionTurns: 20 },
    test: { stateless: false, retentionTurns: 20 },
    compile: { stateless: false, retentionTurns: 20 },
    apply_patch: { stateless: false, retentionTurns: 20 },
    edit: { stateless: false, retentionTurns: 20 },
    write: { stateless: false, retentionTurns: 20 },
};
/**
 * Tools that are always protected from any automatic strategy.
 * These are meta-tools whose removal would corrupt the session.
 */
export const ALWAYS_PROTECTED_TOOLS = new Set([
    "task",
    "skill",
    "todowrite",
    "todoread",
    "compress",
    "compress_message",
    "ctx_archive_search",
    "ctx_archive_retrieve",
    "ctx_archive_release",
    "ctx_tier_update",
    "ctx_compression_status",
    "batch",
    "plan_enter",
    "plan_exit",
    "write",
    "edit",
]);
/** Build the default CoreConfig for a session. */
export function buildDefaultConfig(sessionId) {
    return {
        sessionId,
        profile: "documents",
        recencyGuardTurns: 20,
        compressionRecencyRequests: 3,
        minRepruneInterval: 10,
        clearAtLeast: 2000,
        cacheModel: CACHE_MODEL_DEEPSEEK,
        costRoi: { enabled: true },
        automation: {
            automaticPruning: true,
            modelCompression: true,
        },
        contextTiers: {
            enabled: true,
            warmMaxTokens: "8%",
            warmBudgetMode: "strict",
            ageDemotionEnabled: true,
            warmMaxAgeTurns: 400,
            catalogMaxTokens: "1%",
            retrievalMaxTokens: "8%",
            retrievalTtlTurns: 20,
        },
        cachePrune: {
            afterCompress: true,
            afterTtl: true,
            ttlSeconds: 360,
        },
        summarization: {
            appendOnly: true,
            protectedToolGlobs: [],
            protectedFilePathGlobs: [],
            preserveUserMessages: false,
            preserveProtectTags: true,
            minNetSavingsTokens: 0,
        },
        nearDupe: { enabled: true },
        nudges: {
            lowerThreshold: 150_000,
            midSoftNudge: 250_000,
            upperThreshold: 400_000,
            safetyCap: "90%:30000",
            maskTriggerThreshold: 150_000,
        },
        // Mechanical floor above the safety-cap nudge. Percentage so it scales to any
        // window; per-provider/model overridable like the nudge thresholds. The default
        // safety cap is at most 90% of the window, so the last warning always comes first.
        hardCap: "92%",
        toolClasses: { ...DEFAULT_TOOL_CLASSES },
        modelContextLimit: 1_000_000,
        systemPromptTokens: 0,
    };
}
//# sourceMappingURL=defaults.js.map