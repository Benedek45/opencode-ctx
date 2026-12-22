// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Pure hot/warm/cold compressed-context lifecycle and retrieval planning.
import { CalibratedTokenizer } from "../services/tokenizer.js";
import { resolveThreshold } from "./tokens.js";
function numericBlockId(blockId) {
    const match = /^b(\d+)$/.exec(blockId);
    return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}
function compareBlocks(left, right) {
    return (left.createdAtTurn ?? 0) - (right.createdAtTurn ?? 0)
        || (left.createdAt ?? 0) - (right.createdAt ?? 0)
        || numericBlockId(left.blockId) - numericBlockId(right.blockId)
        || left.blockId.localeCompare(right.blockId);
}
function isActiveRoot(block) {
    return (block.active ?? !block.consumed) && !block.consumed;
}
/** Active, unconsumed graph roots in deterministic oldest-first order. */
export function selectActiveRootBlocks(state) {
    return [...state.blockRegistry.values()].filter(isActiveRoot).sort(compareBlocks);
}
/** Plan archive-ready warm-root demotions required by age or the strict warm cap. */
export function planTierDemotions(state, config, tokenizer, modelContextLimit, currentTurn, allowAgeDemotion = true) {
    const roots = selectActiveRootBlocks(state);
    const warm = roots.filter(block => !block.imageDescriptions && (block.projectionTier ?? "warm") === "warm");
    const eligible = new Set(warm.filter(block => block.durableSourceRef && block.durableSummaryRef).map(block => block.blockId));
    const demoted = new Set();
    for (const block of warm) {
        if (allowAgeDemotion && eligible.has(block.blockId) && currentTurn - (block.updatedAtTurn ?? block.createdAtTurn ?? 0) >= config.warmMaxAgeTurns) {
            demoted.add(block.blockId);
        }
    }
    if (config.warmBudgetMode === "advisory") {
        return { blockIds: warm.filter(block => demoted.has(block.blockId)).map(block => block.blockId) };
    }
    const cap = Math.max(0, resolveThreshold(config.warmMaxTokens, modelContextLimit));
    let retainedTokens = warm.reduce((sum, block) => sum + (demoted.has(block.blockId) ? 0 : tokenizer.countTokens(block.summaryText ?? "")), 0);
    for (const block of warm) {
        if (retainedTokens <= cap)
            break;
        if (demoted.has(block.blockId) || !eligible.has(block.blockId))
            continue;
        demoted.add(block.blockId);
        retainedTokens -= tokenizer.countTokens(block.summaryText ?? "");
    }
    return { blockIds: warm.filter(block => demoted.has(block.blockId)).map(block => block.blockId) };
}
export function applyTierDemotions(state, plan) {
    const changedBlockIds = [];
    const effective = new Set();
    const cuts = new Set();
    for (const blockId of plan.blockIds) {
        const block = state.blockRegistry.get(blockId);
        if (!block || !isActiveRoot(block) || (block.projectionTier ?? "warm") === "cold")
            continue;
        if (!block.durableSourceRef || !block.durableSummaryRef)
            continue;
        block.projectionTier = "cold";
        changedBlockIds.push(blockId);
        for (const id of block.effectiveMessageIds ?? block.sourceMessageIds ?? [])
            effective.add(id);
        cuts.add(`__summary_${blockId}`);
    }
    if (changedBlockIds.length)
        cuts.add("__summary___ctx_cold_catalog");
    return { changedBlockIds, effectiveMessageIds: [...effective], cutIds: [...cuts] };
}
/**
 * Validate a model-authored tier selection and enforce the strict WARM budget.
 * Explicit promotions are protected: if they cannot fit, reject rather than
 * immediately undoing the model's choice.
 */
export function planDirectedTierSelection(state, selection, config, tokenizer, modelContextLimit) {
    const promote = selection.promoteBlockIds ?? [];
    const explicitDemote = selection.demoteBlockIds ?? [];
    if (new Set(promote).size !== promote.length || new Set(explicitDemote).size !== explicitDemote.length) {
        return { ok: false, reason: "tier block IDs must be unique" };
    }
    const overlap = promote.find(blockId => explicitDemote.includes(blockId));
    if (overlap)
        return { ok: false, reason: `${overlap} cannot be both promoted and demoted` };
    const roots = selectActiveRootBlocks(state);
    const rootsById = new Map(roots.map(block => [block.blockId, block]));
    for (const blockId of promote) {
        const block = rootsById.get(blockId);
        if (!block)
            return { ok: false, reason: `${blockId} is not an active root after compression` };
        if ((block.projectionTier ?? "warm") !== "cold")
            return { ok: false, reason: `${blockId} is not cold` };
        if (!block.durableSourceRef || !block.durableSummaryRef)
            return { ok: false, reason: `${blockId} lacks complete durable archives` };
    }
    for (const blockId of explicitDemote) {
        const block = rootsById.get(blockId);
        if (!block)
            return { ok: false, reason: `${blockId} is not an active root after compression` };
        if (block.imageDescriptions)
            return { ok: false, reason: `${blockId} describes images in place and cannot be demoted independently of its message` };
        if ((block.projectionTier ?? "warm") !== "warm")
            return { ok: false, reason: `${blockId} is not warm` };
        if (!block.durableSourceRef || !block.durableSummaryRef)
            return { ok: false, reason: `${blockId} lacks complete durable archives` };
    }
    const promoted = new Set(promote);
    const demoted = new Set(explicitDemote);
    if (config.warmBudgetMode === "advisory") {
        return { ok: true, plan: { promoteBlockIds: [...promote], demoteBlockIds: [...explicitDemote] } };
    }
    const cap = Math.max(0, resolveThreshold(config.warmMaxTokens, modelContextLimit));
    const tierable = roots.filter(block => !block.imageDescriptions);
    let warmTokens = tierable.reduce((sum, block) => {
        const willBeWarm = promoted.has(block.blockId)
            || (!demoted.has(block.blockId) && (block.projectionTier ?? "warm") === "warm");
        return sum + (willBeWarm ? tokenizer.countTokens(block.summaryText ?? "") : 0);
    }, 0);
    for (const block of tierable) {
        if (warmTokens <= cap)
            break;
        const isWarm = promoted.has(block.blockId)
            || (!demoted.has(block.blockId) && (block.projectionTier ?? "warm") === "warm");
        if (!isWarm || promoted.has(block.blockId) || demoted.has(block.blockId))
            continue;
        if (!block.durableSourceRef || !block.durableSummaryRef)
            continue;
        demoted.add(block.blockId);
        warmTokens -= tokenizer.countTokens(block.summaryText ?? "");
    }
    if (warmTokens > cap) {
        return { ok: false, reason: `selected WARM summaries require ${warmTokens} tokens but the budget is ${cap}` };
    }
    return { ok: true, plan: { promoteBlockIds: [...promote], demoteBlockIds: [...demoted] } };
}
/** Apply one validated promotion/demotion batch and return cache-cut attribution. */
export function applyDirectedTierSelection(state, plan) {
    const changedBlockIds = [];
    const effective = new Set();
    const cuts = new Set();
    for (const [blockIds, tier] of [[plan.demoteBlockIds, "cold"], [plan.promoteBlockIds, "warm"]]) {
        for (const blockId of blockIds) {
            const block = state.blockRegistry.get(blockId);
            if (!block || !isActiveRoot(block) || (block.projectionTier ?? "warm") === tier)
                continue;
            block.projectionTier = tier;
            block.updatedAtTurn = state.currentTurn;
            changedBlockIds.push(blockId);
            for (const id of block.effectiveMessageIds ?? block.sourceMessageIds ?? [])
                effective.add(id);
            cuts.add(`__summary_${blockId}`);
            const lease = state.temporaryRetrievals.get(blockId);
            const retrievalMessageId = lease?.messageId;
            for (const [retrievedBlockId, retrieved] of state.temporaryRetrievals) {
                if (retrievedBlockId !== blockId && (!retrievalMessageId || retrieved.messageId !== retrievalMessageId))
                    continue;
                if (retrieved.messageId)
                    effective.add(retrieved.messageId);
                state.temporaryRetrievals.delete(retrievedBlockId);
            }
        }
    }
    if (changedBlockIds.length)
        cuts.add("__summary___ctx_cold_catalog");
    return { changedBlockIds, effectiveMessageIds: [...effective], cutIds: [...cuts] };
}
/** Share of the model window that emergency digests may keep once the cap fires. */
export const EMERGENCY_WARM_SHARE = 0.02;
/**
 * Older emergency digests to move COLD when the hard cap fires. Digests are
 * mechanical, so nothing else ever retires them; in a long session they fill the
 * space each cut frees. The newest ones stay, as do digests somebody promoted.
 */
export function planEmergencyDemotions(state, tokenizer, modelContextLimit) {
    const budget = modelContextLimit * EMERGENCY_WARM_SHARE;
    const blockIds = [];
    let kept = 0;
    for (const block of selectActiveRootBlocks(state).reverse()) {
        if (block.origin !== "emergency" || (block.projectionTier ?? "warm") !== "warm")
            continue;
        if (!block.durableSourceRef || !block.durableSummaryRef)
            continue;
        if ((block.updatedAtTurn ?? 0) > (block.createdAtTurn ?? 0))
            continue;
        kept += tokenizer.countTokens(block.summaryText ?? "");
        if (kept > budget)
            blockIds.push(block.blockId);
    }
    return { blockIds: blockIds.reverse() };
}
function sourceCount(block) {
    return (block.effectiveMessageIds ?? block.sourceMessageIds ?? []).length;
}
/** One catalog line; `group` is newest first and holds consecutive block IDs. */
function catalogEntry(group) {
    const newest = group[0];
    const oldest = group[group.length - 1];
    const topic = newest.topic ?? "legacy";
    if (group.length === 1) {
        return `${newest.blockId} | ${topic} | turn ${newest.createdAtTurn ?? 0} | ${sourceCount(newest)} sources`;
    }
    const sources = group.reduce((sum, block) => sum + sourceCount(block), 0);
    return `${oldest.blockId}..${newest.blockId} | ${topic} | turns ${oldest.createdAtTurn ?? 0}-${newest.createdAtTurn ?? 0} | ${group.length} blocks, ${sources} sources`;
}
/** Emergency blocks share one topic, so runs of consecutive IDs share one line. */
function catalogGroups(cold) {
    const groups = [];
    for (const block of cold) {
        const group = groups[groups.length - 1];
        const previous = group?.[group.length - 1];
        if (previous && previous.origin === "emergency" && block.origin === "emergency"
            && previous.topic === block.topic
            && numericBlockId(previous.blockId) === numericBlockId(block.blockId) + 1) {
            group.push(block);
        }
        else
            groups.push([block]);
    }
    return groups;
}
/**
 * Build a stable newest-first catalog, adding only whole entries that fit.
 * The cap uses the uncalibrated count: the catalog sits at the start of the
 * prompt, so a drifting calibration ratio must not change which entries fit.
 */
export function buildColdCatalog(blocks, config, tokenizer, modelContextLimit) {
    const cold = blocks
        .filter(block => isActiveRoot(block) && (block.projectionTier ?? "warm") === "cold")
        .sort(compareBlocks)
        .reverse();
    const cap = Math.max(0, resolveThreshold(config.catalogMaxTokens, modelContextLimit));
    const counter = tokenizer instanceof CalibratedTokenizer ? tokenizer.base : tokenizer;
    const prefix = "Cold context catalog:";
    const selected = [];
    const selectedBlockIds = [];
    for (const group of catalogGroups(cold)) {
        const candidate = [...selected, catalogEntry(group)];
        const text = `${prefix}\n${candidate.join("\n")}`;
        if (counter.countTokens(text) <= cap) {
            selected.push(candidate.at(-1));
            selectedBlockIds.push(...group.map(block => block.blockId));
        }
    }
    const overflow = cold.length - selectedBlockIds.length;
    let text = selected.length ? `${prefix}\n${selected.join("\n")}` : "";
    if (overflow > 0) {
        const withOverflow = `${text || prefix}\n+${overflow} more cold blocks`;
        if (counter.countTokens(withOverflow) <= cap)
            text = withOverflow;
    }
    return { text, blockIds: selectedBlockIds, overflow };
}
export function planTemporaryRetrieval(state, blockId, mode, tokenCost, config, modelContextLimit, currentTurn) {
    const block = state.blockRegistry.get(blockId);
    if (!block)
        return { ok: false, reason: "missing-block" };
    if ((block.projectionTier ?? "warm") !== "cold")
        return { ok: false, reason: "not-cold" };
    if (mode === "exact" && !block.durableSourceRef)
        return { ok: false, reason: "missing-durable-source" };
    const used = [...(state.temporaryRetrievals?.values() ?? [])]
        .filter(lease => lease.expiresAtTurn > currentTurn && lease.blockId !== blockId)
        .reduce((sum, lease) => sum + lease.tokenCost, 0);
    const cost = Math.max(0, tokenCost);
    const cap = Math.max(0, resolveThreshold(config.retrievalMaxTokens, modelContextLimit));
    if (used + cost > cap)
        return { ok: false, reason: "budget-exceeded" };
    return {
        ok: true,
        retrieval: {
            blockId,
            mode,
            activatedAtTurn: currentTurn,
            expiresAtTurn: currentTurn + config.retrievalTtlTurns,
            tokenCost: cost,
        },
    };
}
export function activateTemporaryRetrieval(state, retrieval) {
    if (!(state.temporaryRetrievals instanceof Map))
        state.temporaryRetrievals = new Map();
    state.temporaryRetrievals.set(retrieval.blockId, retrieval);
}
/** A TTL of N covers exactly N requests: [activatedAtTurn, expiresAtTurn). */
export function expireTemporaryRetrievals(state, currentTurn) {
    if (!(state.temporaryRetrievals instanceof Map))
        state.temporaryRetrievals = new Map();
    const expired = [];
    for (const [blockId, retrieval] of state.temporaryRetrievals) {
        if (currentTurn < retrieval.expiresAtTurn)
            continue;
        expired.push(retrieval);
        state.temporaryRetrievals.delete(blockId);
    }
    return expired.sort((left, right) => left.activatedAtTurn - right.activatedAtTurn || left.blockId.localeCompare(right.blockId));
}
//# sourceMappingURL=contextTiers.js.map