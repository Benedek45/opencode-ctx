// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Pure planning and transactional application for compression graph updates.

import type { CoreConfig } from "../../types/config.js";
import type { ImagePart, NeutralMessage, ToolPart } from "../../types/neutral.js";
import type { BlockMetadata, CompressionMode, CoreState, ImageDescription, MessageCompressionEntry } from "../../types/state.js";
import { cloneCoreState } from "../../types/state.js";
import type { Tokenizer } from "../../services/tokenizer.js";
import { estimateMessageTokens, estimatePartTokens } from "../tokens.js";
import { matchesGlob } from "../glob.js";
import { isRealAssistant } from "../requests.js";
import { imageDescriptionText, withImageDescriptions } from "./images.js";

export interface CompressionRequest {
  /** Internal-only capability: never included in a model-facing tool schema. */
  origin?: "emergency";
  mode: CompressionMode;
  topic: string;
  /** Optional source label retained for tool/UI display. */
  content?: string;
  summary?: string;
  batchTopic?: string;
  startRef?: string;
  endRef?: string;
  messageRef?: string;
  durableSourceRef?: string;
  durableSummaryRef?: string;
  /**
   * Blocks inside the target whose summaries this summary supersedes. They are
   * consumed like any included block, but their text is not carried verbatim.
   */
  rewriteBlockIds?: string[];
  images?: ImageDescription[];
}

export interface CompressionPlan {
  request: CompressionRequest;
  directMessageIds: string[];
  effectiveMessageIds: string[];
  directToolCallIds: string[];
  effectiveToolCallIds: string[];
  consumedBlockIds: string[];
  anchorMessageId: string;
  startRef: string;
  endRef: string;
  protectedContent: string[];
  finalSummary: string;
  sourceTokens: number;
  summaryTokens: number;
  netTokens: number;
}

export interface CompressionValidationError {
  index: number;
  code: "missing-field" | "empty-field" | "missing-target" | "reversed-range" | "empty-range" | "recent-range" | "overlap" | "invalid-block-reference" | "insufficient-savings" | "partial-tool-lifecycle" | "invalid-image";
  message: string;
}

export type CompressionBatchPlanResult =
  | { ok: true; plans: CompressionPlan[] }
  | { ok: false; errors: CompressionValidationError[] };

export interface PlanCompressionBatchInput {
  messages: NeutralMessage[];
  requests: CompressionRequest[];
  state: CoreState;
  config: CoreConfig;
  tokenizer: Tokenizer;
}

export interface ApplyCompressionBatchInput extends PlanCompressionBatchInput {
  nowMs: number;
}

export type ApplyCompressionBatchResult =
  | { ok: true; messages: NeutralMessage[]; state: CoreState; plans: CompressionPlan[]; blockIds: string[] }
  | { ok: false; errors: CompressionValidationError[] };

function blockFromMessage(message: NeutralMessage): string | undefined {
  for (const part of message.parts) if (part.type === "summary-block") return part.blockId;
  return message.imageBlockId;
}

function resolveMessage(ref: string, messages: NeutralMessage[]): NeutralMessage | undefined {
  return messages.find(message => message.id === ref || message.ref === ref || blockFromMessage(message) === ref);
}

/**
 * Explain why a ref could not be resolved against the current projection, so a
 * caller can retry with a valid boundary instead of concluding the engine is
 * broken. Refs are write-once, so a stale ref can usually be traced back to the
 * block that absorbed its message.
 */
function describeMissingRef(ref: string | undefined, state: CoreState): string {
  if (!ref) return "no ref was supplied";
  const rawId = state.messageIds.byRef.get(ref);
  if (rawId) {
    for (const raw of state.blockRegistry.values()) {
      const block = legacyBlock(raw);
      if (!block.active || block.consumed) continue;
      if (block.effectiveMessageIds.includes(rawId)) {
        return `ref "${ref}" was already compressed into block ${block.blockId}`;
      }
    }
    return `ref "${ref}" is no longer present in the projected context`;
  }
  return `ref "${ref}" was not found`;
}

/** Span of currently resolvable refs, for quick boundary re-targeting. */
function currentRefSpan(messages: NeutralMessage[]): string {
  const refs = messages.map(message => message.ref).filter((ref): ref is string => Boolean(ref)).sort();
  if (refs.length === 0) return "no message refs are currently available";
  return `current refs span ${refs[0]}..${refs[refs.length - 1]}`;
}

function toolIds(messages: NeutralMessage[]): string[] {
  const result: string[] = [];
  for (const message of messages) for (const part of message.parts) if (part.type === "tool") result.push(part.callId);
  return [...new Set(result)];
}

function serializeMessage(message: NeutralMessage): string {
  return message.parts.map(part => {
    if (part.type === "text" || part.type === "reasoning" || part.type === "summary-block") return part.text;
    if (part.type === "step-start") return part.label ?? "";
    if (part.type === "image") return "";
    const input = typeof part.input === "string" ? part.input : JSON.stringify(part.input);
    return `[TOOL: ${part.tool}]\nInput: ${input}\nOutput: ${part.output ?? ""}`;
  }).filter(Boolean).join("\n");
}

function extractPaths(value: unknown, key = "", seen = new Set<unknown>()): string[] {
  if (value === null || value === undefined || seen.has(value)) return [];
  if (typeof value === "string") {
    return /(?:path|file|filename|directory|dir|cwd|root)$/i.test(key) ? [value] : [];
  }
  if (typeof value !== "object") return [];
  seen.add(value);
  if (Array.isArray(value)) return value.flatMap(item => extractPaths(item, key, seen));
  return Object.entries(value as Record<string, unknown>).flatMap(([childKey, child]) => extractPaths(child, childKey, seen));
}

export function protectedContent(messages: NeutralMessage[], config: CoreConfig): string[] {
  const result: string[] = [];
  const summarization = config.summarization;
  for (const message of messages) {
    const serialized = serializeMessage(message);
    if ((summarization.preserveUserMessages ?? false) && message.role === "user" && serialized) result.push(serialized);
    if (summarization.preserveProtectTags ?? true) {
      result.push(...(serialized.match(/<protect>[\s\S]*?<\/protect>/g) ?? []));
    }
    for (const part of message.parts) {
      if (part.type === "tool") {
        const toolProtected = (summarization.protectedToolGlobs ?? []).some(glob => matchesGlob(part.tool, glob));
        const pathProtected = extractPaths(part.input).some(path =>
          (summarization.protectedFilePathGlobs ?? []).some(glob => matchesGlob(path, glob))
        );
        if (toolProtected || pathProtected) {
          const input = typeof part.input === "string" ? part.input : JSON.stringify(part.input);
          result.push(`[TOOL: ${part.tool}]\nInput: ${input}\nOutput: ${part.output ?? ""}`);
        }
      }
    }
  }
  return [...new Set(result)];
}

/** Append mechanically protected source content to a model supplied summary. */
export function appendProtectedContent(messages: NeutralMessage[], summary: string, config: CoreConfig): string {
  const preserved = protectedContent(messages, config);
  return preserved.length ? `${summary}\n\n${preserved.join("\n\n")}` : summary;
}

export function preserveIncludedBlockSummaries(
  summary: string,
  blockIds: string[],
  state: CoreState,
  rewriteBlockIds: readonly string[] = [],
): { summary: string; invalidBlockIds: string[] } {
  const included = new Set(blockIds);
  const rewritten = new Set(rewriteBlockIds);
  const referenced = [...summary.matchAll(/\((b\d+)\)/g)].map(match => match[1]);
  const invalidBlockIds = [...new Set(referenced.filter(blockId => !included.has(blockId)))];
  const preservedFor = (blockId: string): string | undefined => {
    const block = state.blockRegistry.get(blockId);
    return block ? `### Preserved ${blockId}\n${block.summaryText ?? ""}` : undefined;
  };
  // One pass over the model's own text: the first placeholder of an included block
  // expands, any later mention becomes the bare id, and inserted bodies are never
  // rescanned. Repeating a block's whole summary per mention only wastes context.
  const placed = new Set<string>();
  let expanded = summary.replace(/\((b\d+)\)/g, (match, blockId: string) => {
    if (!included.has(blockId)) return match;
    if (rewritten.has(blockId) || placed.has(blockId)) return blockId;
    const preserved = preservedFor(blockId);
    if (preserved === undefined) return match;
    placed.add(blockId);
    return preserved;
  });
  for (const blockId of blockIds) {
    if (rewritten.has(blockId) || placed.has(blockId)) continue;
    // An emergency digest is explicitly NOT a model summary. Allow a later
    // model to replace it; `(bN)` still requests exact retention when desired.
    if (state.blockRegistry.get(blockId)?.origin === "emergency") continue;
    const preserved = preservedFor(blockId);
    if (preserved === undefined) continue;
    placed.add(blockId);
    expanded = `${expanded}\n\n${preserved}`;
  }
  return { summary: expanded, invalidBlockIds };
}

/** Count real model requests strictly after each message over the complete input. */
export function compressionRequestAges(messages: readonly NeutralMessage[]): Map<string, number> {
  let requestsAfter = 0;
  const ages = new Map<string, number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    ages.set(message.id, requestsAfter);
    if (isRealAssistant(message) && !message.isInFlight) requestsAfter++;
  }
  return ages;
}

export function isRecent(messages: readonly NeutralMessage[], guard: number, ages: ReadonlyMap<string, number>): boolean {
  if (guard <= 0) return false;
  // Unknown targets fail closed; tool parts share their containing message's age.
  return messages.some(message => (ages.get(message.id) ?? 0) < guard);
}

function legacyBlock(meta: BlockMetadata): BlockMetadata {
  const effective = meta.effectiveMessageIds ?? meta.sourceMessageIds;
  return {
    ...meta,
    runId: meta.runId ?? "legacy",
    mode: meta.mode ?? "range",
    topic: meta.topic ?? "legacy",
    startRef: meta.startRef ?? meta.sourceMessageIds[0] ?? "",
    endRef: meta.endRef ?? meta.sourceMessageIds.at(-1) ?? "",
    anchorMessageId: meta.anchorMessageId ?? meta.sourceMessageIds[0] ?? "",
    active: meta.active ?? !meta.consumed,
    deactivatedByUser: meta.deactivatedByUser ?? false,
    includedBlockIds: meta.includedBlockIds ?? meta.consumedBlockIds ?? [],
    consumedBlockIds: meta.consumedBlockIds ?? [],
    parentBlockIds: meta.parentBlockIds ?? [],
    directMessageIds: meta.directMessageIds ?? meta.sourceMessageIds,
    effectiveMessageIds: effective,
    directToolCallIds: meta.directToolCallIds ?? [],
    effectiveToolCallIds: meta.effectiveToolCallIds ?? [],
    sourceTokens: meta.sourceTokens ?? meta.tokens,
    summaryTokens: meta.summaryTokens ?? meta.tokens,
    netTokens: meta.netTokens ?? 0,
    summaryText: meta.summaryText ?? "",
    projectionTier: meta.projectionTier ?? "warm",
    createdAt: meta.createdAt ?? 0,
    updatedAt: meta.updatedAt ?? meta.createdAt ?? 0,
    updatedAtTurn: meta.updatedAtTurn ?? meta.createdAtTurn,
  };
}

/** Rebuild the dedicated compression index from durable active graph metadata. */
export function buildCompressionIndex(state: CoreState): Map<string, MessageCompressionEntry> {
  const index = new Map<string, MessageCompressionEntry>();
  for (const raw of state.blockRegistry.values()) {
    const block = legacyBlock(raw);
    if (!block.active || block.consumed || block.imageDescriptions) continue;
    for (const messageId of block.effectiveMessageIds) {
      index.set(messageId, { messageId, replacedByBlockId: block.blockId, masked: false, offloaded: false });
    }
  }
  return index;
}

/** Validate and resolve every request before any state mutation. */
export function planCompressionBatch(input: PlanCompressionBatchInput): CompressionBatchPlanResult {
  const { messages, requests, state, config, tokenizer } = input;
  const errors: CompressionValidationError[] = [];
  const plans: CompressionPlan[] = [];
  const occupied = new Set<string>();
  const ages = config.compressionRecencyRequests > 0 ? compressionRequestAges(messages) : new Map<string, number>();

  requests.forEach((request, index) => {
    let malformed = false;
    const fields = request.images === undefined ? [["topic", request.topic], ["summary", request.summary]] : [["topic", request.topic]];
    for (const [field, value] of fields) {
      // Tool arguments are untrusted model output; a missing field must be a
      // validation error, never a TypeError that aborts the whole tool call.
      if (typeof value !== "string") {
        malformed = true;
        errors.push({ index, code: "missing-field", message: `${field} is required and must be a string` });
      } else if (!value.trim()) {
        errors.push({ index, code: "empty-field", message: `${field} must not be empty` });
      }
    }
    // Later planning tokenizes and expands the summary; it cannot proceed safely.
    if (malformed) return;
    let selected: NeutralMessage[] = [];
    if (request.mode === "range") {
      const start = request.startRef ? resolveMessage(request.startRef, messages) : undefined;
      const end = request.endRef ? resolveMessage(request.endRef, messages) : undefined;
      if (!start || !end) {
        const boundary = !start ? "start" : "end";
        const missing = !start ? request.startRef : request.endRef;
        errors.push({
          index,
          code: "missing-target",
          message: `range ${boundary} ${describeMissingRef(missing, state)}; ${currentRefSpan(messages)}`,
        });
      } else {
        const startIndex = messages.indexOf(start);
        const endIndex = messages.indexOf(end);
        if (startIndex > endIndex) errors.push({ index, code: "reversed-range", message: "range start follows range end" });
        else selected = messages.slice(startIndex, endIndex + 1).filter(message => request.origin === "emergency" || !message.isIgnored || message.isSummary);
      }
    } else {
      const message = request.messageRef ? resolveMessage(request.messageRef, messages) : undefined;
      if (!message) {
        errors.push({
          index,
          code: "missing-target",
          message: `${describeMissingRef(request.messageRef, state)}; ${currentRefSpan(messages)}`,
        });
      } else selected = [message];
    }
    if (selected.length === 0 && !errors.some(error => error.index === index)) {
      errors.push({ index, code: "empty-range", message: "target resolves to no messages" });
    }
    if (request.origin !== "emergency" && selected.length && isRecent(selected, config.compressionRecencyRequests, ages)) {
      errors.push({ index, code: "recent-range", message: `target intersects the last ${config.compressionRecencyRequests} model requests (compression recency guard)` });
    }

    if (request.images !== undefined) {
      const message = selected[0];
      const fail = (message: string) => errors.push({ index, code: "invalid-image", message });
      if (request.mode !== "message" || request.origin || request.rewriteBlockIds || request.summary !== undefined) {
        fail("images require a message target and cannot be combined with summary or rewriteBlockIds");
        return;
      }
      if (!message) return;
      if (message.role === "system" || message.isIgnored || message.isSummary || message.isManualReplacement || message.imageBlockId) {
        fail("choose an uncompressed visible message with images; restore its image block before describing more images in it");
        return;
      }
      if (message.parts.some(part => part.type === "tool" && (part.status === "pending" || part.status === "running"))) {
        errors.push({ index, code: "partial-tool-lifecycle", message: "wait until the message's tools finish before describing its images" });
        return;
      }
      const sourceImages = message.parts.filter((part): part is ImagePart => part.type === "image" && part.description === undefined);
      const available = new Set(sourceImages.map(image => image.index));
      const seen = new Set<number>();
      if (!Array.isArray(request.images) || request.images.length === 0 || request.images.length > available.size || !request.images.every(image => {
        if (!image || !Number.isSafeInteger(image.index) || seen.has(image.index)
          || !available.has(image.index)
          || typeof image.description !== "string" || !image.description.trim()) return false;
        seen.add(image.index);
        return true;
      })) {
        fail(`supply distinct existing image indexes and non-empty descriptions (available: ${sourceImages.map(image => image.index).join(", ") || "none"})`);
        return;
      }
      if (occupied.has(message.id)) errors.push({ index, code: "overlap", message: "batch targets overlap" });
      occupied.add(message.id);
      const images = request.images.map(image => ({ index: image.index, description: image.description.trim() })).sort((a, b) => a.index - b.index);
      const finalSummary = images.map(imageDescriptionText).join("\n");
      const sourceTokens = sourceImages.filter(image => seen.has(image.index)).reduce((total, image) => total + estimatePartTokens(image, tokenizer), 0);
      const summaryTokens = images.reduce((total, image) => total + tokenizer.countTokens(imageDescriptionText(image)), 0);
      const netTokens = sourceTokens - summaryTokens;
      if (netTokens < Math.max(1, config.summarization.minNetSavingsTokens ?? 0)) {
        errors.push({ index, code: "insufficient-savings", message: `image descriptions save ${netTokens} tokens, below the configured minimum` });
      }
      const ref = request.messageRef ?? message.id;
      plans.push({ request: { ...request, images }, directMessageIds: [message.id], effectiveMessageIds: [message.id],
        directToolCallIds: toolIds(selected), effectiveToolCallIds: toolIds(selected), consumedBlockIds: [],
        anchorMessageId: message.id, startRef: ref, endRef: ref, protectedContent: [], finalSummary, sourceTokens, summaryTokens, netTokens });
      return;
    }

    const consumedBlockIds = [...new Set(selected.map(blockFromMessage).filter((id): id is string => Boolean(id)))];
    const directMessageIds = selected.map(message => message.id);
    const effectiveMessageIds: string[] = [];
    const effectiveToolCallIds: string[] = [];
    for (const message of selected) {
      const blockId = blockFromMessage(message);
      const raw = blockId ? state.blockRegistry.get(blockId) : undefined;
      if (raw) {
        const block = legacyBlock(raw);
        effectiveMessageIds.push(...block.effectiveMessageIds);
        effectiveToolCallIds.push(...block.effectiveToolCallIds);
      } else {
        effectiveMessageIds.push(message.id);
        effectiveToolCallIds.push(...toolIds([message]));
      }
    }
    const effective = [...new Set(effectiveMessageIds)];
    if (request.origin === "emergency") {
      const activeIndex = buildCompressionIndex(state);
      if (selected.some(m => m.isSummary || activeIndex.has(m.id))) {
        errors.push({ index, code: "overlap", message: "emergency span intersects an existing compression block" });
      }
      const selectedIds = new Set(directMessageIds);
      const selectedCalls = new Set(toolIds(selected));
      if (selected.some(m => m.parts.some(p => p.type === "tool" && (p.status === "pending" || p.status === "running")))
        || messages.some(m => !selectedIds.has(m.id) && m.parts.some(p => p.type === "tool" && selectedCalls.has(p.callId)))) {
        errors.push({ index, code: "partial-tool-lifecycle", message: "emergency span would split an incomplete or shared tool lifecycle" });
      }
    }
    if (effective.some(id => occupied.has(id))) errors.push({ index, code: "overlap", message: "batch targets overlap" });
    effective.forEach(id => occupied.add(id));

    // Mechanical digests already preserve bounded users and all mandatory content.
    // Do not interpret historical `(bN)` strings as model-authored placeholders.
    const preserved = request.origin === "emergency" ? [] : protectedContent(selected, config);
    const summary = request.summary ?? "";
    const summaryWithProtected = preserved.length ? `${summary}\n\n${preserved.join("\n\n")}` : summary;
    // Model-supplied: accept only string ids naming blocks inside this target whose
    // current summary is archived, so the superseded text stays retrievable.
    const requestedRewrites: unknown = request.rewriteBlockIds ?? [];
    const rewriteBlockIds: string[] = [];
    if (!Array.isArray(requestedRewrites) || requestedRewrites.some(id => typeof id !== "string")) {
      errors.push({ index, code: "invalid-block-reference", message: "rewriteBlockIds must be an array of block ids" });
    } else {
      for (const blockId of new Set(requestedRewrites as string[])) {
        if (!consumedBlockIds.includes(blockId)) {
          errors.push({ index, code: "invalid-block-reference",
            message: `rewriteBlockIds names ${blockId}, which is not a compressed block inside the target` });
        } else if (!state.blockRegistry.get(blockId)?.durableSummaryRef) {
          errors.push({ index, code: "invalid-block-reference",
            message: `${blockId} cannot be rewritten: its current summary is not archived` });
        } else rewriteBlockIds.push(blockId);
      }
    }
    const nested = request.origin === "emergency"
      ? { summary: summaryWithProtected, invalidBlockIds: [] }
      : preserveIncludedBlockSummaries(summaryWithProtected, consumedBlockIds, state, rewriteBlockIds);
    if (nested.invalidBlockIds.length > 0) {
      errors.push({
        index,
        code: "invalid-block-reference",
        message: `summary references block(s) outside the target: ${nested.invalidBlockIds.join(", ")}. A block id in parentheses is a placeholder; to only mention a block, write its id without parentheses`,
      });
    }
    const finalSummary = nested.summary;
    const sourceTokens = selected.reduce((sum, message) => {
      const nestedId = blockFromMessage(message);
      const nested = nestedId ? state.blockRegistry.get(nestedId) : undefined;
      return sum + (nested && !nested.imageDescriptions ? nested.sourceTokens : estimateMessageTokens(message, tokenizer));
    }, 0);
    const summaryTokens = tokenizer.countTokens(finalSummary);
    const netTokens = sourceTokens - summaryTokens;
    if (request.origin !== "emergency" && netTokens < (config.summarization.minNetSavingsTokens ?? 0)) {
      errors.push({ index, code: "insufficient-savings", message: `net savings ${netTokens} are below the configured minimum` });
    }
    plans.push({
      request,
      directMessageIds,
      effectiveMessageIds: effective,
      directToolCallIds: toolIds(selected),
      effectiveToolCallIds: [...new Set(effectiveToolCallIds)],
      consumedBlockIds,
      anchorMessageId: effective[0] ?? selected[0]?.id ?? "",
      startRef: request.mode === "message" ? request.messageRef ?? "" : request.startRef ?? "",
      endRef: request.mode === "message" ? request.messageRef ?? "" : request.endRef ?? "",
      protectedContent: preserved,
      finalSummary,
      sourceTokens,
      summaryTokens,
      netTokens,
    });
  });
  return errors.length ? { ok: false, errors } : { ok: true, plans };
}

/** Apply an already validated batch to a cloned state and cloned message array. */
export function applyCompressionBatch(input: ApplyCompressionBatchInput): ApplyCompressionBatchResult {
  const planned = planCompressionBatch(input);
  if (!planned.ok) return planned;
  const state = cloneCoreState(input.state);
  let messages = input.messages.map(message => ({ ...message, parts: message.parts.map(part => ({ ...part })) }));
  const blockIds: string[] = [];
  const runId = `r${state.nextRunId++}`;

  for (const plan of planned.plans) {
    const blockId = `b${state.nextBlockId++}`;
    blockIds.push(blockId);
    for (const childId of plan.consumedBlockIds) {
      const raw = state.blockRegistry.get(childId);
      if (!raw) continue;
      const child = legacyBlock(raw);
      child.active = false;
      child.consumed = true;
      child.parentBlockIds = [...new Set([...child.parentBlockIds, blockId])];
      child.updatedAt = input.nowMs;
      child.updatedAtTurn = state.currentTurn;
      state.blockRegistry.set(childId, child);
      for (const [anchor, activeId] of state.activeByAnchorMessageId) if (activeId === childId) state.activeByAnchorMessageId.delete(anchor);
      const childLease = state.temporaryRetrievals.get(childId);
      const retrievalMessageId = childLease?.messageId;
      for (const [retrievedBlockId, retrieval] of state.temporaryRetrievals) {
        if (retrievedBlockId === childId || (retrievalMessageId && retrieval.messageId === retrievalMessageId)) {
          state.temporaryRetrievals.delete(retrievedBlockId);
        }
      }
    }
    const meta: BlockMetadata = {
      ...(plan.request.images ? { imageDescriptions: plan.request.images } : {}),
      blockId,
      origin: plan.request.origin,
      runId,
      mode: plan.request.mode,
      topic: plan.request.topic,
      batchTopic: plan.request.batchTopic,
      startRef: plan.startRef,
      endRef: plan.endRef,
      anchorMessageId: plan.anchorMessageId,
      active: true,
      deactivatedByUser: false,
      includedBlockIds: [...plan.consumedBlockIds],
      consumedBlockIds: [...plan.consumedBlockIds],
      parentBlockIds: [],
      directMessageIds: [...plan.directMessageIds],
      effectiveMessageIds: [...plan.effectiveMessageIds],
      directToolCallIds: [...plan.directToolCallIds],
      effectiveToolCallIds: [...plan.effectiveToolCallIds],
      sourceMessageIds: [...plan.effectiveMessageIds],
      sourceTokens: plan.sourceTokens,
      summaryTokens: plan.summaryTokens,
      netTokens: plan.netTokens,
      tokens: plan.summaryTokens,
      summaryText: plan.finalSummary,
      durableSourceRef: plan.request.durableSourceRef,
      durableSummaryRef: plan.request.durableSummaryRef,
      projectionTier: "warm",
      createdAt: input.nowMs,
      updatedAt: input.nowMs,
      createdAtTurn: state.currentTurn,
      updatedAtTurn: state.currentTurn,
      consumed: false,
    };
    state.blockRegistry.set(blockId, meta);
    state.activeByAnchorMessageId.set(meta.anchorMessageId, blockId);
    state.latestSummaryBlockId = blockId;
    if (meta.imageDescriptions) {
      const { imageDescriptions } = meta;
      messages = messages.map(message => message.id === meta.anchorMessageId
        ? withImageDescriptions(message, blockId, imageDescriptions) : message);
    } else {
      const source = new Set(meta.effectiveMessageIds);
      messages = messages.map(message => source.has(message.id) || plan.directMessageIds.includes(message.id) ? { ...message, isIgnored: true } : message);
      const foundInsertAt = messages.findIndex(message => message.id === meta.anchorMessageId);
      const insertAt = foundInsertAt < 0 ? messages.length : foundInsertAt;
      const anchorCreatedAt = messages[insertAt]?.createdAt ?? input.nowMs;
      messages.splice(insertAt, 0, {
        id: `__summary_${blockId}`,
        ref: blockId,
        role: "assistant",
        sessionId: state.sessionId,
        createdAt: anchorCreatedAt,
        isSummary: true,
        parts: [{ type: "summary-block", blockId, text: meta.summaryText }],
      });
    }
    if (plan.request.origin !== "emergency") state.stats.totalCompressRuns++;
    if (plan.request.origin === "emergency") {
      for (const id of meta.effectiveMessageIds) {
        state.hardCapDroppedIds.delete(id);
        state.silentHardCapDroppedIds.delete(id);
      }
    }
    const saved = Math.max(0, meta.netTokens);
    state.stats.totalTokensCompressed += saved;
    state.stats.totalTokensSaved += saved;
  }
  state.compressionIndex = buildCompressionIndex(state);
  return { ok: true, messages, state, plans: planned.plans, blockIds };
}
