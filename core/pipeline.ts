// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Pipeline: orchestrates the context management transform.
// Stages: tagging → budget → cascade → apply decisions → escalation masking
//         (only on sustained nudge non-compliance) → hard cap → nudges → finalize

import type { NeutralMessage } from "../types/neutral.js";
import type { CoreConfig } from "../types/config.js";
import type { CoreState } from "../types/state.js";
import type { PipelineResult, PipelineInput, CompressRequest } from "../types/adapter.js";
import type { TelemetryEvent } from "../types/telemetry.js";
import type { Tokenizer } from "../services/tokenizer.js";
import { CalibratedTokenizer } from "../services/tokenizer.js";
import { runTagging } from "./tagging.js";
import { computeBudgetBreakdown } from "./budget.js";
import { runCascade } from "./cascade.js";
import { applyDecisions } from "./applyDecisions.js";
import { runHardCap } from "./strategies/hardCap.js";
import { runObservationMask, type OffloadRequest } from "./strategies/observationMask.js";
import { buildTightenedRecencyConfig } from "./strategies/guards.js";
import {
  getNudgeLevel,
  buildNudgeText,
  shouldInjectCompress,
  updateNudgeEscalation,
  shouldForceMechanicalEscalation,
  resolveCompressionTarget,
  buildContextStatusText,
  appendNudgeToLastUser,
} from "./nudges.js";
import { isRealAssistant, isRealUser } from "./requests.js";
import { runFinalize } from "./finalize.js";
import { estimateContextTokens, estimateMessageTokens, resolveThreshold } from "./tokens.js";
import { runStateGc } from "./stateGc.js";
import { selectCompressRange } from "./compress/execute.js";
import { applyManualOverrides } from "./manualOverrides.js";
import { hasPendingProjectionRewrite, recordProjectionEdit } from "./projectionEdits.js";
import { applyTierDemotions, expireTemporaryRetrievals, planEmergencyDemotions, planTierDemotions } from "./contextTiers.js";
import { cachePruneAllowed, isColdCache } from "./budget/costRoi.js";
import { planCompressionCandidates } from "./compress/eligibility.js";
import { upgradeNearDupeDecisions } from "./strategies/nearDupe.js";
import { emergencyRequests, emergencyBlockStats, emergencyDigestReserve } from "./compress/emergency.js";

/** Services required by the pipeline. */
export interface PipelineServices {
  tokenizer: Tokenizer;
  /** Workspace directory for offloaded files. */
  workspaceDir: string;
  /**
   * Optional telemetry sink. When provided, the pipeline emits typed events
   * for every pruning decision (dedup, stale-error, near-dupe, mask, offload)
   * as well as nudge injections and the end-of-turn pipeline-complete summary.
   * Adapters typically route this to their Logger at debug level.
   */
  telemetry?: (event: TelemetryEvent) => void;
}

/**
 * Run the full context management pipeline.
 *
 * This is a pure transform: it does not call the model, write files, or
 * perform any I/O. Offload write requests are returned for the adapter to handle.
 */
export function runPipeline(
  input: PipelineInput,
  services: PipelineServices
): PipelineResult & { offloadRequests: OffloadRequest[] } {
  const { messages, state, config, nowMs } = input;
  const { request } = input;
  const lastDelivery = state.contextTokenMetrics.lastDeliveredRequest;
  const repeatedRequest = request != null && request.id === lastDelivery?.id;
  const { workspaceDir } = services;
  const emit = services.telemetry;
  const restoredCalls = new Set(upgradeNearDupeDecisions(state));
  if (restoredCalls.size > 0) {
    recordProjectionEdit(state, messages.filter(message => message.parts.some(part =>
      part.type === "tool" && restoredCalls.has(part.callId))).map(message => message.id));
  }

  // Counts completed pipeline projections, not user messages. Besides session
  // telemetry, adapters use this monotonic value to version exact persisted
  // projections, so every state-changing transform advances the generation.
  state.stats.totalTurns++;

  // Read BEFORE the cascade: a pending dashboard edit rewrites the cached prefix
  // on this request regardless of what else happens, so the cascade's cache gates
  // (core/budget/costRoi.ts) treat deferred pruning as free this turn.
  let prefixRewritePending = hasPendingProjectionRewrite(state);

  // Stage 1: Tagging
  const tagged = runTagging(messages, state);
  const manualOverrideSource = tagged.map(message => ({
    ...message,
    parts: message.parts.map(part => ({ ...part })),
  }));

  // Only completed assistant input usage describes a provider cache lookup.
  // Once the adapter marks a model, its request-matched consumed IDs are the
  // sole evidence that usage belongs to THIS model (neutral messages have no
  // provider identity). In particular, old-model history and zero-usage stubs
  // cannot turn a warm prefix into a false cold-cache signal.
  const matchedIds = state.contextTokenMetrics.modelKey
    ? new Set(state.contextTokenMetrics.consumedCalibrationAssistantIds ?? [])
    : undefined;
  const withTokens = tagged.filter(m =>
    m.role === "assistant" && !m.isSummary && !m.isManualReplacement && !m.isIgnored
    && (matchedIds === undefined || matchedIds.has(m.id))
    && m.tokens !== undefined
    && m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite > 0
  );
  const latestWithTokens = withTokens[withTokens.length - 1];
  if (latestWithTokens?.tokens) {
    // A miss writes the prompt back to the cache, so the next request finds it
    // warm. Only a provider that neither reads nor writes has nothing to protect;
    // some never report writes, so a single miss after a hit is not enough.
    const before = withTokens[withTokens.length - 2]?.tokens;
    state.lastCacheMiss = latestWithTokens.tokens.cacheRead === 0
      && latestWithTokens.tokens.cacheWrite === 0
      && (before?.cacheRead ?? 0) === 0;
  }

  // The prefix is lost on this request anyway, so leftovers of earlier user turns
  // (old statuses, reasoning of compress turns) can go without an extra cache miss.
  const compressRuns = state.stats.totalCompressRuns;
  const resetsBefore = state.prefixReset?.count;
  if (isColdCache(state.lastRequestTime, nowMs, config.cacheModel, state.lastCacheMiss)
    || state.prefixReset?.compressRuns !== compressRuns) {
    state.prefixReset = {
      userMessageId: [...tagged].reverse().find(isRealUser)?.id,
      compressRuns,
      count: (state.prefixReset?.count ?? 0) + 1,
    };
    delete state.contextTokenMetrics.earlierStatuses;
  }

  // The adapter associates provider usage with the exact prior outbound request
  // (raw request tail -> first subsequent assistant) and updates calibration
  // before entering the pure core. Apply that model-specific ratio exactly once.
  const tokenizer: Tokenizer =
    state.tokenCalibration.sampleCount > 0 &&
    Math.abs(state.tokenCalibration.ratio - 1.0) > 0.01
      ? new CalibratedTokenizer(services.tokenizer, state.tokenCalibration.ratio)
      : services.tokenizer;
  const automaticPruning = config.automation.automaticPruning;
  const modelCompression = config.automation.modelCompression;

  // Tier lifecycle runs independently of model-driven compression. Coalesce all
  // demotions and expired retrieval leases into one pending projection rewrite.
  const expiredRetrievals = expireTemporaryRetrievals(state, state.currentTurn);
  const projectionOptions = {
    automaticPruning,
    contextTiers: config.contextTiers,
    tokenizer,
    modelContextLimit: config.modelContextLimit,
  };
  // Both tier and cascade economics must use what the model can actually see.
  // Reuse the projection unless demotion below changes its visible contents.
  let visibleBeforeCascade = applyDecisions(tagged, state, projectionOptions);
  if (automaticPruning && config.contextTiers.enabled) {
    const activeTokens = estimateContextTokens(visibleBeforeCascade, tokenizer) + (config.systemPromptTokens || 0);
    const demotions = applyTierDemotions(state, planTierDemotions(
      state,
      config.contextTiers,
      tokenizer,
      config.modelContextLimit,
      state.currentTurn,
      config.contextTiers.ageDemotionEnabled && cachePruneAllowed(config, state, nowMs, activeTokens)
    ));
    const changedIds = new Set(demotions.effectiveMessageIds);
    const cutIds = new Set(demotions.cutIds);
    for (const retrieval of expiredRetrievals) {
      if (retrieval.messageId) changedIds.add(retrieval.messageId);
    }
    if (demotions.changedBlockIds.length > 0 || expiredRetrievals.length > 0) {
      recordProjectionEdit(state, changedIds, cutIds);
      prefixRewritePending = true;
    }
    if (demotions.changedBlockIds.length > 0) {
      visibleBeforeCascade = applyDecisions(tagged, state, projectionOptions);
    }
  } else if (expiredRetrievals.length > 0) {
    // Explicit retrieval TTLs remain real even when automatic pruning or tier
    // demotion is disabled. Expiry changes old retrieval tool results adapter-side.
    recordProjectionEdit(state, expiredRetrievals.flatMap(retrieval => retrieval.messageId ? [retrieval.messageId] : []));
    prefixRewritePending = true;
  }

  // Compression and persisted mechanical decisions define the automatic
  // visible projection. Budget and cascade economics must see that projection,
  // not the raw recovery sources that a WARM summary or COLD catalog replaces.
  // Keep the full tagged list for manual keep/replace and decision GC below.
  const budget = computeBudgetBreakdown(visibleBeforeCascade, config, tokenizer);

  // Stage 3: Cascade (mechanical strategies — gated recompute). The explicit
  // automation master switch skips both new decisions and later mechanical
  // passes; persisted decisions remain stored for deterministic re-enable.
  const cascadeResult = automaticPruning
    ? runCascade(
        visibleBeforeCascade,
        state.currentTurn,
        config,
        state,
        tokenizer,
        workspaceDir,
        nowMs,
        emit
      )
    : {
        messages: visibleBeforeCascade,
        tokensSaved: 0,
        dedupCount: 0,
        staleErrorCount: 0,
        nearDupeCount: 0,
        maskedCount: 0,
        offloadedCount: 0,
        offloadRequests: [],
      };

  // Update state stats (only NEW savings from this recompute pass)
  state.stats.totalTokensSaved += cascadeResult.tokensSaved;

  // Stage 3b: Apply decisions (ungated, every turn while enabled)
  // Re-applies ALL stored decisions (dedup/stale/mask/compress) to the re-fed
  // original messages so the outgoing prefix is stable even when the gate skips
  // recompute. This is the core of the decide/apply split (P1).
  // Merge decisions for visible raw messages into the complete tagged list.
  // A synthetic summary/catalog is reinserted exactly once by applyDecisions;
  // covered originals retain their exact source parts for recovery and GC.
  const cascadeById = new Map(cascadeResult.messages
    .filter(message => !message.isSummary && !message.isIgnored)
    .map(message => [message.id, message]));
  const fullAfterCascade = tagged.map(message => cascadeById.get(message.id) ?? message);
  const afterApply = applyDecisions(fullAfterCascade, state, {
    automaticPruning,
    contextTiers: config.contextTiers,
    tokenizer,
    modelContextLimit: config.modelContextLimit,
  });

  // Stage 3c: Nudge-escalation masking — if the prior request's escalation state shows
  // sustained non-compliance (>= ESCALATION_STREAK_THRESHOLD consecutive requests
  // at "upper"/"safety-cap" with no intervening compress run), force one extra
  // masking pass with a tightened recency guard, mirroring hardCap's Phase 1 but
  // firing BEFORE the hard cap instead of waiting for the token ceiling.
  // Rationale: nudges only ASK the model to compress; if it keeps ignoring them,
  // there is no host hook that lets this adapter invoke the model directly to
  // force a real narrative compress (see core/nudges.ts). Reclaiming headroom
  // mechanically now — while still less destructive than hardCap's whole-message
  // drops — is the strongest available fallback short of that ceiling, and
  // sustained non-compliance is itself a signal that waiting for the ceiling is
  // too late to preserve summary quality.
  let afterEscalation = afterApply;
  let escalationOffloadRequests: OffloadRequest[] = [];
  let escalationTokensSaved = 0;
  const compressRequests: CompressRequest[] = [];
  // A prior streak already establishes ignored actionable nudges. Mechanical
  // masking has its own age guard; it needs no current compression candidate.
  const unacknowledgedAttempt = (state.nudgeEscalation.attempts ?? 0) > (state.nudgeEscalation.attemptsAtLastCheck ?? 0);
  // The streak only changes when a nudge is delivered. Escalating on every later
  // request of that tool loop would rewrite the cached prefix each time.
  const midLoop = request != null && request.userMessageId === undefined;
  const escalationDue = modelCompression && !repeatedRequest && !midLoop && !unacknowledgedAttempt
    && shouldForceMechanicalEscalation(state.nudgeEscalation);
  if (escalationDue && automaticPruning) {
    // buildTightenedRecencyConfig clamps BOTH recencyGuardTurns and every tool
    // class's retentionTurns to 2 — clamping recencyGuardTurns alone would not
    // reach classified tools (read/bash/edit/etc.), since getRetentionTurns
    // prefers their fixed per-class value (core/strategies/guards.ts).
    const escalationConfig: CoreConfig = {
      ...buildTightenedRecencyConfig(config, 2),
      costRoi: { enabled: false },
      minRepruneInterval: 0,
      clearAtLeast: 0,
    };
    const escalationResult = runObservationMask(
      afterApply,
      state.currentTurn,
      escalationConfig,
      state,
      workspaceDir,
      tokenizer,
      nowMs,
      emit
    );
    afterEscalation = escalationResult.messages;
    state.stats.totalTokensSaved += escalationResult.tokensSaved;
    escalationOffloadRequests = escalationResult.offloadRequests;
    escalationTokensSaved = escalationResult.tokensSaved;

  }
  // Form validator-compatible requests from the final visible projection after caps.

  // Stage 3d: Hard cap — model-independent policy floor. Fires only when
  // context is near the limit (config.hardCap, default "92%"): force-mask tool
  // outputs, then drop the oldest whole messages, so a request can never exceed
  // the provider's real context limit even if the model ignored every nudge.
  let beforeHardCap = afterEscalation;
  let digestsRetired = false;
  const capSystemTokens = (config.systemPromptTokens || 0)
    + (automaticPruning ? emergencyDigestReserve(messages, afterEscalation, state, config, tokenizer) : 0);
  if (automaticPruning && config.contextTiers.enabled && (input.resumeHardCap === true
    || estimateContextTokens(afterEscalation, tokenizer) + capSystemTokens
      > resolveThreshold(config.hardCap, config.modelContextLimit))) {
    // The cap rewrites the prompt anyway. Retire old digests before cutting more
    // of the conversation; their blocks and archives stay individually restorable.
    const demotions = applyTierDemotions(state, planEmergencyDemotions(state, tokenizer, config.modelContextLimit));
    if (demotions.changedBlockIds.length > 0) {
      recordProjectionEdit(state, demotions.effectiveMessageIds, demotions.cutIds);
      prefixRewritePending = true;
      digestsRetired = true;
      beforeHardCap = applyDecisions(fullAfterCascade, state, projectionOptions);
    }
  }
  const hardCapResult = automaticPruning
    ? runHardCap(
        beforeHardCap,
        state.currentTurn,
        { ...config, systemPromptTokens: capSystemTokens },
        state,
        workspaceDir,
        tokenizer,
        nowMs,
        messages,
        input.resumeHardCap === true ? "resume" : digestsRetired ? "continue" : "start",
      )
    : {
        messages: afterEscalation,
        tokensSaved: 0,
        droppedCount: 0,
        offloadRequests: [],
        fired: false,
        remainingTokens: estimateContextTokens(afterEscalation, tokenizer) + (config.systemPromptTokens || 0),
        underCap: true,
      };
  state.stats.totalTokensSaved += hardCapResult.tokensSaved;
  // Explicit user projection edits are authoritative over automatic decisions.
  // They are applied after the mechanical cap so the dashboard shows exactly
  // what will be sent. The control plane reports the resulting token count so a
  // user can see if a forced keep/replacement exceeds the configured cap.
  const afterOverrides = applyManualOverrides(hardCapResult.messages, state, manualOverrideSource);

  // A manual keep restores exact raw content, including messages/tool outputs
  // previously marked by the policy cap. Clear those stale skip markers before
  // the provider-limit pass so it can still mask or drop the restored content if
  // keeping it would make the actual request invalid.
  if (automaticPruning) {
    for (const [messageId, override] of state.manualOverrides) {
      if (override.mode !== "keep") continue;
      state.hardCapDroppedIds.delete(messageId);
      state.silentHardCapDroppedIds.delete(messageId);
      const source = manualOverrideSource.find(message => message.id === messageId);
      for (const part of source?.parts ?? []) {
        if (part.type !== "tool") continue;
        state.maskDecisions.delete(part.callId);
        state.messageIndex.delete(part.callId);
      }
    }
  }

  // Manual keep/replace edits may add substantial content after the configured
  // 92% policy cap. Respect those edits while there is room, but never let them
  // bypass the provider's actual context limit. This second pass uses the model
  // limit itself, not the lower policy cap.
  const previousRequestTokens = repeatedRequest ? lastDelivery?.previousTokens : state.contextTokenMetrics.lastRequestTokens;
  const emergency = emergencyBlockStats(state);
  const compressionTarget = resolveCompressionTarget(config);
  const preEmergencyTokens = estimateContextTokens(afterOverrides, tokenizer) + (config.systemPromptTokens || 0);
  const reserveMetrics = {
    emergency,
    modelKey: state.contextTokenMetrics.modelKey,
    currentTokens: preEmergencyTokens,
    previousTokens: previousRequestTokens,
    addedTokens: previousRequestTokens === undefined ? undefined : preEmergencyTokens - previousRequestTokens,
    targetTokens: compressionTarget,
    tokensToRemove: Math.max(0, preEmergencyTokens - compressionTarget),
  };
  const reserveText = [
    buildContextStatusText(reserveMetrics, modelCompression),
    buildNudgeText("safety-cap", preEmergencyTokens, budget.effectiveBudget, state.nudgeEscalation.ignoredStreak + 1),
  ].filter(Boolean).join("\n\n");
  const anchorText = [state.contextTokenMetrics.anchoredStatus, ...state.contextTokenMetrics.earlierStatuses ?? []]
    .map(status => status?.text ?? "").join("\n\n");
  const contextSuffixReserve = input.injectContextStatus
    ? tokenizer.countTokens(reserveText) + tokenizer.countTokens(anchorText) + 128 : 0;
  // Finalize adds one visible ref tag to each eligible message after this cap.
  // Reserve the exact current overhead up front; pruning can only reduce it.
  const beforeFinalizeTokens = estimateContextTokens(afterOverrides, tokenizer);
  const finalizeTagReserve = Math.max(
    0,
    estimateContextTokens(runFinalize(afterOverrides), tokenizer) - beforeFinalizeTokens,
  );
  const providerReserve = contextSuffixReserve + finalizeTagReserve;
  const emergencyCapResult = automaticPruning
    ? runHardCap(
        afterOverrides,
        state.currentTurn,
        { ...config, hardCap: Math.max(0, config.modelContextLimit - providerReserve),
          systemPromptTokens: (config.systemPromptTokens || 0)
            + emergencyDigestReserve(messages, afterOverrides, state, config, tokenizer) },
        state,
        workspaceDir,
        tokenizer,
        nowMs,
        messages,
        input.resumeHardCap === true ? "resume" : "start",
      )
    : {
        messages: afterOverrides,
        tokensSaved: 0,
        droppedCount: 0,
        offloadRequests: [],
        fired: false,
        remainingTokens: estimateContextTokens(afterOverrides, tokenizer) + (config.systemPromptTokens || 0),
        underCap: estimateContextTokens(afterOverrides, tokenizer) + (config.systemPromptTokens || 0)
          <= config.modelContextLimit - providerReserve,
      };
  state.stats.totalTokensSaved += emergencyCapResult.tokensSaved;
  const afterHardCap = emergencyCapResult.messages;

  // Stage 4: Nudges (compute nudge level after cascade + apply + escalation + hard cap)
  // GC needs the full pre-finalize list so persisted decisions for ignored
  // messages survive host re-feed. The status calculation below uses finalized
  // messages so its self-reported count includes all visible ref tags.
  runStateGc(afterHardCap, state);
  const finalizedBase = input.injectContextStatus === true
    ? withEarlierStatuses(runFinalize(afterHardCap), state, resetsBefore !== state.prefixReset?.count, config, tokenizer)
    : runFinalize(afterHardCap);
  const compressionCandidates = planCompressionCandidates(finalizedBase, state, config, tokenizer);
  const basePostCascadeTokens = estimateContextTokens(finalizedBase, tokenizer) + (config.systemPromptTokens || 0);
  let predictedTokens = basePostCascadeTokens;
  let nudgeLevel: ReturnType<typeof getNudgeLevel> = "none";
  let updatedEscalation = state.nudgeEscalation;
  let nudgeText: string | undefined;
  let contextStatusText = "";
  let contextMetrics = {
    emergency,
    modelKey: state.contextTokenMetrics.modelKey,
    currentTokens: predictedTokens,
    previousTokens: previousRequestTokens,
    addedTokens: previousRequestTokens === undefined ? undefined : predictedTokens - previousRequestTokens,
    targetTokens: compressionTarget,
    tokensToRemove: Math.max(0, predictedTokens - compressionTarget),
  };
  let withContextStatus = finalizedBase;
  // Even if the cap could not meet the conservative worst-case reserve, build
  // the exact suffix and admit it when the fully counted request still fits.
  const mayInjectContextStatus = input.injectContextStatus === true;
  const newestFirst = [...finalizedBase].reverse();
  const conversationTail = request === undefined
    ? newestFirst.find(message => isRealUser(message) || (isRealAssistant(message) && !message.isInFlight))
    : undefined;
  const userTarget = request?.userMessageId ?? (conversationTail && isRealUser(conversationTail) ? conversationTail.id : undefined);
  const latestUser = newestFirst.find(isRealUser);
  const persistedAnchor = state.contextTokenMetrics.anchoredStatus;
  const reusableAnchor = persistedAnchor && (persistedAnchor.userMessageId === latestUser?.id || !latestUser)
    ? persistedAnchor : undefined;
  const anchoredBase = mayInjectContextStatus && reusableAnchor
    ? appendNudgeToLastUser(finalizedBase, reusableAnchor.text, reusableAnchor.userMessageId) : finalizedBase;
  const freshUserTarget = userTarget && (!repeatedRequest || reusableAnchor?.userMessageId !== userTarget)
    && finalizedBase.some(message => message.id === userTarget && message.parts.some(part => part.type === "text"))
    ? userTarget : undefined;
  // Deliver only on a fresh user message. Text on the newest tool result would
  // have to move on the next request, which rewrites the cached prompt tail.
  const canDeliver = !mayInjectContextStatus || Boolean(freshUserTarget);
  let freshSuffix = "";
  let statusConverged = !mayInjectContextStatus;
  // The status contains its own count. Iterate to a fixed point (normally two
  // passes; extra passes cover digit-width and tokenizer boundary changes).
  for (let iteration = 0; iteration < 32; iteration++) {
    nudgeLevel = canDeliver && modelCompression ? getNudgeLevel(predictedTokens, config) : "none";
    updatedEscalation = canDeliver && !repeatedRequest
      ? updateNudgeEscalation(
          nudgeLevel,
          state.stats.totalCompressRuns,
          state.nudgeEscalation,
          compressionCandidates.candidates.length > 0,
        )
      : state.nudgeEscalation;
    contextMetrics = {
      emergency,
      modelKey: state.contextTokenMetrics.modelKey,
      currentTokens: predictedTokens,
      previousTokens: previousRequestTokens,
      addedTokens: previousRequestTokens === undefined ? undefined : predictedTokens - previousRequestTokens,
      targetTokens: compressionTarget,
      tokensToRemove: Math.max(0, predictedTokens - compressionTarget),
    };
    contextStatusText = buildContextStatusText(contextMetrics, modelCompression, compressionCandidates);
    nudgeText = buildNudgeText(nudgeLevel, predictedTokens, budget.effectiveBudget, updatedEscalation.ignoredStreak, compressionCandidates);
    freshSuffix = [contextStatusText, nudgeText].filter(Boolean).join("\n\n");
    withContextStatus = !mayInjectContextStatus ? finalizedBase
      : freshUserTarget ? appendNudgeToLastUser(finalizedBase, freshSuffix, freshUserTarget)
      : anchoredBase;
    const next = estimateContextTokens(withContextStatus, tokenizer) + (config.systemPromptTokens || 0);
    if (next === predictedTokens) {
      statusConverged = true;
      break;
    }
    predictedTokens = next;
  }
  // A custom tokenizer could theoretically fail to converge, or an unusually
  // long status could exceed the conservative reserve. Never let observability
  // text itself push an otherwise valid request beyond the provider limit.
  const injectedTokens = estimateContextTokens(withContextStatus, tokenizer) + (config.systemPromptTokens || 0);
  if (mayInjectContextStatus && (!statusConverged || injectedTokens > config.modelContextLimit)) {
    const anchoredTokens = estimateContextTokens(anchoredBase, tokenizer) + (config.systemPromptTokens || 0);
    withContextStatus = anchoredTokens <= config.modelContextLimit ? anchoredBase : finalizedBase;
    predictedTokens = withContextStatus === anchoredBase ? anchoredTokens : basePostCascadeTokens;
    // Nothing was delivered, so do not advance the "model ignored this nudge"
    // streak or claim an injected compression request.
    nudgeLevel = "none";
    updatedEscalation = state.nudgeEscalation;
    contextMetrics = {
      emergency,
      modelKey: state.contextTokenMetrics.modelKey,
      currentTokens: predictedTokens,
      previousTokens: previousRequestTokens,
      addedTokens: previousRequestTokens === undefined ? undefined : predictedTokens - previousRequestTokens,
      targetTokens: compressionTarget,
      tokensToRemove: Math.max(0, predictedTokens - compressionTarget),
    };
    contextStatusText = "";
    nudgeText = undefined;
    if (freshUserTarget) delete state.contextTokenMetrics.anchoredStatus;
  } else if (mayInjectContextStatus && freshUserTarget && freshSuffix) {
    state.contextTokenMetrics.anchoredStatus = {
      userMessageId: freshUserTarget,
      text: freshSuffix,
    };
  }
  if (!canDeliver) contextStatusText = withContextStatus === anchoredBase ? reusableAnchor?.text ?? "" : "";
  if (request) state.contextTokenMetrics.lastDeliveredRequest = { id: request.id, previousTokens: previousRequestTokens };
  state.nudgeEscalation = updatedEscalation;
  const injectCompress = modelCompression && compressionCandidates.candidates.length > 0 && shouldInjectCompress(nudgeLevel);
  if (modelCompression && compressionCandidates.candidates.length > 0
    && (escalationDue || getNudgeLevel(predictedTokens, config) !== "none")) {
    for (const candidate of compressionCandidates.candidates) {
      compressRequests.push({ ...candidate, topic: escalationDue ? "escalation" : "stable-context" });
    }
    emit?.({ type: "compress-request", messageCount: compressionCandidates.candidates
      .reduce((total, candidate) => total + candidate.messageIds.length, 0) });
  }
  state.contextTokenMetrics.lastRequestTokens = predictedTokens;
  state.contextTokenMetrics.lastRequestSequence = state.stats.totalTurns;

  // Stage 5: Finalize is idempotent. `withContextStatus` was built from the
  // finalized base so the fixed-point count already includes visible ref tags.
  const finalized = runFinalize(withContextStatus);

  // A pending dashboard edit rides on exactly this projection. The cache-bust
  // accounting is NOT applied here: the caller acknowledges it only once the host
  // has actually received these messages (see PipelineResult.projectionEdit), so a
  // failure between projection and delivery leaves the edit pending.
  const projectionEdit = prefixRewritePending || hasPendingProjectionRewrite(state)
    ? measureProjectionEditImpact(afterHardCap, finalized, state, tokenizer)
    : undefined;

  const estimatedTokens = estimateContextTokens(finalized, tokenizer) + (config.systemPromptTokens || 0);
  // Preserve exact returned accounting. On normal converged paths this equals
  // the model-visible status count because that count was computed after tags.
  contextMetrics.currentTokens = estimatedTokens;
  contextMetrics.addedTokens = previousRequestTokens === undefined ? undefined : estimatedTokens - previousRequestTokens;
  contextMetrics.tokensToRemove = Math.max(0, estimatedTokens - compressionTarget);
  state.contextTokenMetrics.lastRequestTokens = estimatedTokens;

  // Record the time of this request so the next turn's Cost-ROI gate can measure
  // cache idle time (warm vs cold) against config.cacheModel.effectiveTtlSeconds.
  state.lastRequestTime = nowMs;

  // Emit pipeline-complete telemetry for the full turn
  if (emit) {
    const actualInput = latestWithTokens?.tokens
      ? latestWithTokens.tokens.input + latestWithTokens.tokens.cacheRead + latestWithTokens.tokens.cacheWrite
      : 0;
    const actualOutput = latestWithTokens?.tokens?.output ?? 0;
    emit({
      type: "pipeline-complete",
      inputTokens: actualInput,
      outputTokens: actualOutput,
      savedTokens: cascadeResult.tokensSaved + escalationTokensSaved + hardCapResult.tokensSaved + emergencyCapResult.tokensSaved,
    });
  }

  return {
    messages: finalized,
    state,
    nudgeText,
    shouldInjectCompress: injectCompress,
    estimatedTokens,
    contextStatusText,
    contextMetrics,
    savedThisRun: cascadeResult.tokensSaved + escalationTokensSaved + hardCapResult.tokensSaved + emergencyCapResult.tokensSaved,
    cumulativeSaved: state.stats.totalTokensSaved,
    compressRequests,
    emergencyRequests: automaticPruning
      ? emergencyRequests(messages, state, config, tokenizer, { deferSilent: input.deferSilentEmergency === true })
      : [],
    hardCapFired: digestsRetired || hardCapResult.fired || emergencyCapResult.fired,
    compressionCandidates,
    projectionEdit,
    telemetryEvents: [], // events are streamed via emit callback; array is for callers without a callback
    offloadRequests: [
      ...cascadeResult.offloadRequests,
      ...escalationOffloadRequests,
      ...hardCapResult.offloadRequests,
      ...emergencyCapResult.offloadRequests,
    ],
  };
}

/**
 * Measure the prompt-cache cost of the dashboard edits delivered this turn.
 *
 * `rewrittenTokens` counts the tokens the provider must re-write rather than read
 * from cache: everything from the earliest edited position to the end of the
 * outgoing context. The cut point uses finalize's stable `(createdAt, input
 * position)` ordering, so equal timestamps do not charge byte-stable messages
 * that were ordered before the edited source.
 *
 * Only the sources recorded by the pending edits are measured, so an override
 * that was already delivered on an earlier turn does not inflate this turn's
 * reported cost. When the pending change is not attributable to specific
 * messages (a block action), the whole context is reported, since any position
 * may differ.
 */
function measureProjectionEditImpact(
  preFinalize: NeutralMessage[],
  finalized: NeutralMessage[],
  state: CoreState,
  tokenizer: Tokenizer
): { editedMessages: number; rewrittenTokens: number } {
  const pendingIds = state.projectionEditPendingIds ?? [];
  const cutIds = state.projectionEditCutIds ?? [];
  // A block action should normally supply its effective source IDs. If legacy
  // metadata has no coverage list, conservatively report the whole rewrite
  // rather than attributing it to unrelated historical manual overrides.
  if (pendingIds.length === 0 && cutIds.length === 0) {
    return {
      editedMessages: 0,
      rewrittenTokens: finalized.reduce(
        (total, message) => total + estimateMessageTokens(message, tokenizer),
        0
      ),
    };
  }
  const edited = new Set(pendingIds);
  const affected = new Set([...pendingIds, ...cutIds]);
  // Count each edited SOURCE once: a replace contributes both the suppressed
  // original and its synthetic replacement to the pre-finalize list.
  const editedSources = new Set<string>();
  const ordered = preFinalize
    .map((message, inputIndex) => ({ message, inputIndex }))
    .sort((left, right) =>
      left.message.createdAt - right.message.createdAt || left.inputIndex - right.inputIndex
    );
  let cutIndex = Number.POSITIVE_INFINITY;
  for (let index = 0; index < ordered.length; index++) {
    const message = ordered[index].message;
    const sourceId = message.isManualReplacement && message.id.startsWith("__manual_")
      ? message.id.slice("__manual_".length)
      : message.id;
    if (!affected.has(sourceId)) continue;
    if (edited.has(sourceId)) editedSources.add(sourceId);
    cutIndex = Math.min(cutIndex, index);
  }
  const editedMessages = editedSources.size;
  if (!Number.isFinite(cutIndex)) {
    return {
      editedMessages: 0,
      rewrittenTokens: finalized.reduce(
        (total, message) => total + estimateMessageTokens(message, tokenizer),
        0
      ),
    };
  }

  const rewrittenIds = new Set(
    ordered
      .slice(cutIndex)
      .filter(({ message }) => !message.isIgnored)
      .map(({ message }) => message.id)
  );
  let rewrittenTokens = 0;
  for (const message of finalized) {
    if (rewrittenIds.has(message.id)) rewrittenTokens += estimateMessageTokens(message, tokenizer);
  }
  return { editedMessages, rewrittenTokens };
}

/**
 * Keep the status each earlier user message was delivered with. Removing it when
 * the next user message arrives would change text that is already cached and
 * resend everything after it.
 */
function withEarlierStatuses(
  messages: NeutralMessage[],
  state: CoreState,
  prefixLost: boolean,
  config: CoreConfig,
  tokenizer: Tokenizer,
): NeutralMessage[] {
  const metrics = state.contextTokenMetrics;
  const latestUser = [...messages].reverse().find(isRealUser);
  const anchor = metrics.anchoredStatus;
  if (anchor && latestUser && anchor.userMessageId !== latestUser.id) {
    if (!prefixLost) metrics.earlierStatuses = [...metrics.earlierStatuses ?? [], anchor];
    delete metrics.anchoredStatus;
  }
  const visible = new Set(messages.filter(message => !message.isIgnored).map(message => message.id));
  const kept = (metrics.earlierStatuses ?? [])
    .filter(status => visible.has(status.userMessageId) && status.userMessageId !== latestUser?.id);
  delete metrics.earlierStatuses;
  if (kept.length === 0) return messages;
  const result = kept.reduce((list, status) => appendNudgeToLastUser(list, status.text, status.userMessageId), messages);
  if (estimateContextTokens(result, tokenizer) + (config.systemPromptTokens || 0) > config.modelContextLimit) return messages;
  metrics.earlierStatuses = kept;
  return result;
}
