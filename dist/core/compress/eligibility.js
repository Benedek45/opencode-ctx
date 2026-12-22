import { estimateMessageTokens } from "../tokens.js";
import { appendProtectedContent, compressionRequestAges, isRecent, preserveIncludedBlockSummaries, } from "./transaction.js";
const MAX_REPORTED_CANDIDATES = 3;
/**
 * Supply the complete visible conversation, not a selected suffix: request ages
 * deliberately use exactly the transaction validator's full-input basis.
 * Returns at most three stable contiguous ranges, largest first. Source estimates exclude
 * hidden originals; validation still uses its historical block source accounting.
 * A real summary must be preflighted again: its size and retained facts can fail
 * the savings gate even when this minimal-summary estimate passes.
 */
export function planCompressionCandidates(messages, state, config, tokenizer) {
    const report = { candidates: [], eligibleTokens: 0, protectedTokens: 0 };
    const ages = compressionRequestAges(messages);
    // Mirror resolveMessage's first-match semantics without a full validator scan per message.
    const aliases = new Map();
    const calls = new Map();
    const messageOccurrences = new Map();
    const coveredSources = new Set();
    const sourceOwners = new Map();
    for (const block of state.blockRegistry.values()) {
        if (!(block.active ?? !block.consumed) || block.consumed)
            continue;
        for (const id of new Set(block.effectiveMessageIds ?? block.sourceMessageIds)) {
            coveredSources.add(id);
            sourceOwners.set(id, (sourceOwners.get(id) ?? 0) + 1);
        }
    }
    for (const [index, message] of messages.entries()) {
        messageOccurrences.set(message.id, (messageOccurrences.get(message.id) ?? 0) + 1);
        for (const alias of [message.id, message.ref, ...message.parts.flatMap(part => part.type === "summary-block" ? [part.blockId] : [])]) {
            if (alias && !aliases.has(alias))
                aliases.set(alias, index);
        }
        for (const part of message.parts)
            if (part.type === "tool") {
                calls.set(part.callId, (calls.get(part.callId) ?? 0) + 1);
            }
    }
    const accepted = [];
    let run = [];
    let sourceTokens = 0;
    let validationSourceTokens = 0;
    let hadEligible = false;
    const flush = () => {
        if (!run.length)
            return;
        // Same preservation and block expansion as preflight, using a one-character
        // nonempty summary. This is only an estimate, never a promise of net savings.
        const blockIds = [...new Set(run.flatMap(message => message.parts.flatMap(part => part.type === "summary-block" ? [part.blockId] : []).concat(message.imageBlockId ?? [])))];
        const preserved = preserveIncludedBlockSummaries(appendProtectedContent(run, "S", config), blockIds, state);
        if (!preserved.invalidBlockIds.length
            && Math.min(sourceTokens, validationSourceTokens) - tokenizer.countTokens(preserved.summary) >= (config.summarization.minNetSavingsTokens ?? 0)) {
            accepted.push({ startRef: run[0].ref, endRef: run.at(-1).ref,
                messageIds: run.map(message => message.id), sourceTokens });
        }
        run = [];
        sourceTokens = 0;
        validationSourceTokens = 0;
    };
    for (const [index, message] of messages.entries()) {
        if (message.isIgnored && !message.isSummary) {
            flush();
            continue;
        }
        const tokens = estimateMessageTokens(message, tokenizer);
        const summaries = message.parts.filter(part => part.type === "summary-block");
        const block = summaries.length === 1 ? state.blockRegistry.get(summaries[0].blockId) : undefined;
        const structural = Boolean(message.ref && aliases.get(message.ref) === index
            && messageOccurrences.get(message.id) === 1
            && message.role !== "system" && !message.isManualReplacement
            && !message.id.startsWith("__manual_")
            && !message.id.startsWith("__ctx_cold_")
            && state.manualOverrides.get(message.id)?.mode !== "replace"
            && (summaries.length ? summaries.length === 1 && message.parts.length === 1
                && block && (block.active ?? !block.consumed) && !block.consumed
                && !block.deactivatedByUser && (block.parentBlockIds ?? []).length === 0
                && (block.effectiveMessageIds ?? block.sourceMessageIds).length > 0
                && (block.effectiveMessageIds ?? block.sourceMessageIds).every(id => sourceOwners.get(id) === 1)
                && block.durableSourceRef && block.durableSummaryRef
                && state.activeByAnchorMessageId.get(block.anchorMessageId) === block.blockId
                : !message.isSummary && !message.id.startsWith("__summary_")
                    && (!coveredSources.has(message.id) || (message.imageBlockId && sourceOwners.get(message.id) === 1))
                    && !state.compressionIndex.get(message.id)?.replacedByBlockId)
            && message.parts.every(part => part.type !== "tool" || ((part.status === "completed" || part.status === "error")
                && Boolean(part.callId) && calls.get(part.callId) === 1)));
        const recent = isRecent([message], config.compressionRecencyRequests, ages);
        if (!config.automation.modelCompression || !structural || recent) {
            flush();
            report.protectedTokens += tokens;
            if (structural && recent && config.automation.modelCompression) {
                const wait = config.compressionRecencyRequests - (ages.get(message.id) ?? 0);
                report.requestsUntilEligible = Math.min(report.requestsUntilEligible ?? wait, wait);
            }
            continue;
        }
        hadEligible = true;
        report.eligibleTokens += tokens;
        run.push(message);
        sourceTokens += tokens;
        validationSourceTokens += block?.sourceTokens ?? tokens;
    }
    flush();
    // Largest first: offering the oldest ranges regardless of size can advertise a
    // few hundred tokens while most of the eligible context goes unmentioned.
    // The sort is stable, so equal ranges keep conversation order.
    report.totalCandidates = accepted.length;
    report.candidates = [...accepted].sort((a, b) => b.sourceTokens - a.sourceTokens).slice(0, MAX_REPORTED_CANDIDATES);
    if (!report.candidates.length)
        report.reason = !config.automation.modelCompression ? "compression-disabled"
            : hadEligible ? "insufficient-estimate" : report.protectedTokens > 0 ? "protectedcontent" : "noeligible";
    return report;
}
//# sourceMappingURL=eligibility.js.map