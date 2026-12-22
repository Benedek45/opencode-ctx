// PolyForm Noncommercial License 1.0.0 — see LICENSE
// HardCap strategy: a model-independent context policy floor with explicit
// `underCap=false` reporting when protected/recent content makes it impossible.
//
// Nudges only ASK the model to compress; if it ignores them, context can grow
// until the provider returns a context-length error. This pass is the mechanical
// backstop. It fires only near the top of the budget (config.hardCap, default
// "92%" of modelContextLimit) and FORCES context back under the cap without any
// model cooperation:
//   Phase 1 — force-mask/offload ALL eligible tool outputs (Cost-ROI gate
//             bypassed: at the hard cap, avoiding an API error outranks cache
//             economics).
//   Phase 2 — select oldest contiguous removable spans for durable emergency
//             blocks. Until the adapter commits them, visible gap notices replace
//             the spans. The adapter retries uncommitted spans on the next request.
//
// Every cut rewrites the prompt, so a pass that fires frees space down to
// HARD_CAP_RELEASE_RATIO of the cap. Stopping at the cap itself would let the
// next tool result trigger another cut and another full resend.
//
// Decisions persist in state (maskDecisions via Phase 1; hardCapDroppedIds via
// Phase 2) so applyDecisions re-applies them every turn under the re-fed history.

import type { NeutralMessage } from "../../types/neutral.js";
import type { CoreConfig } from "../../types/config.js";
import type { CoreState } from "../../types/state.js";
import type { Tokenizer } from "../../services/tokenizer.js";
import { defaultTokenizer } from "../../services/tokenizer.js";
import { resolveThreshold, estimateContextTokens, estimateMessageTokens } from "../tokens.js";
import { isAlwaysProtected, buildTightenedRecencyConfig } from "./guards.js";
import { runObservationMask, type OffloadRequest } from "./observationMask.js";
import { buildEmergencyDigest, withEmergencyGapNotices } from "../compress/emergency.js";
import { recordProjectionEdit } from "../projectionEdits.js";
import { compressionRequestAges } from "../compress/transaction.js";
import { isRealAssistant, isRealUser } from "../requests.js";

/**
 * Share of the cap a firing pass reduces the context to. With the default 92%
 * cap this is about 78% of the window, below the safety nudge, so the model is
 * asked to compress before the cap can fire again.
 */
export const HARD_CAP_RELEASE_RATIO = 0.85;

/**
 * Always-protected tools whose old calls an emergency block may still cover. The
 * change is on disk, the digest names the file and the original is archived. As
 * barriers they left coding loops with nothing to remove but fragments.
 */
const REMOVABLE_FILE_TOOLS = new Set(["edit", "write"]);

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
export function runHardCap(
  messages: NeutralMessage[],
  currentTurn: number,
  config: CoreConfig,
  state: CoreState,
  workspaceDir: string,
  tokenizer: Tokenizer = defaultTokenizer,
  nowMs = 0,
  /** Exact pre-mask originals, so required protected content is never digested from placeholders. */
  sourceMessages: NeutralMessage[] = messages,
  /**
   * "resume" finishes a cut whose spans were just committed as blocks: mask down
   * to the release level even below the cap, but remove further spans only above
   * it. "continue" follows a step that already rewrote the prompt because the cap
   * was reached: free space down to the release level in the same rewrite.
   */
  pass: "start" | "resume" | "continue" = "start",
): HardCapResult {
  const hardCapTokens = resolveThreshold(config.hardCap, config.modelContextLimit);
  const releaseTokens = Math.floor(hardCapTokens * HARD_CAP_RELEASE_RATIO);
  let current = estimateContextTokens(messages, tokenizer) + (config.systemPromptTokens || 0);

  if (!Number.isFinite(hardCapTokens) || current <= (pass === "start" ? hardCapTokens : releaseTokens)) {
    return {
      messages,
      tokensSaved: 0,
      droppedCount: 0,
      offloadRequests: [],
      fired: false,
      remainingTokens: current,
      underCap: current <= hardCapTokens,
    };
  }

  let working = messages;
  let tokensSaved = 0;
  const offloadRequests: OffloadRequest[] = [];

  // ── Phase 1: force-mask/offload all eligible tool outputs (gate bypassed) ──
  // At the hard cap we no longer care about cache economics — preventing the API
  // error wins. Reuse observationMask with a synthetic config that disables every
  // gate and keeps only the freshest turns. buildTightenedRecencyConfig clamps
  // BOTH recencyGuardTurns and every tool class's retentionTurns to 2 — clamping
  // recencyGuardTurns alone would not reach classified tools (read/bash/edit/
  // etc.), since getRetentionTurns prefers their fixed per-class value.
  const forcedConfig: CoreConfig = {
    ...buildTightenedRecencyConfig(config, 2),
    costRoi: { enabled: false },
    minRepruneInterval: 0,
    clearAtLeast: 0,
  };
  const masked = runObservationMask(
    working,
    currentTurn,
    forcedConfig,
    state,
    workspaceDir,
    tokenizer,
    nowMs
  );
  working = masked.messages;
  tokensSaved += masked.tokensSaved;
  offloadRequests.push(...masked.offloadRequests);
  current = estimateContextTokens(working, tokenizer) + (config.systemPromptTokens || 0);

  // ── Phase 2: oldest contiguous spans, with digest overhead reserved ──
  let droppedCount = 0;
  if (current > (pass === "resume" ? hardCapTokens : releaseTokens)) {
    const keepRecentRequests = Math.max(config.recencyGuardTurns, 4);
    const latestUserId = [...sourceMessages].reverse().find(message => !message.isIgnored && isRealUser(message))?.id;
    const positionalAges = working.some(message => isRealAssistant(message) && message.turn === undefined)
      ? compressionRequestAges(sourceMessages) : undefined;

    const runs: number[][] = [];
    let run: number[] = [];
    const flush = () => { if (run.length) runs.push(run); run = []; };
    for (let i = 0; i < working.length; i++) {
      const m = working[i];
      const requestTurn = m.turn ?? m.parts.find(part => part.type === "tool")?.turn;
      if (m.isIgnored || m.isSummary || m.imageBlockId || state.hardCapDroppedIds.has(m.id)
        || m.id === latestUserId
        || (isRealAssistant(m) && (requestTurn === undefined ? positionalAges?.get(m.id) ?? 0 : currentTurn - requestTurn) < keepRecentRequests)
        || m.isManualReplacement || m.id.startsWith("__")
        || m.parts.some(p => p.type === "tool" && ((isAlwaysProtected(p.tool) && !REMOVABLE_FILE_TOOLS.has(p.tool)) || p.status === "pending" || p.status === "running"))) {
        flush(); continue;
      }
      // Tool turn metadata remains authoritative even in a partial/tool-only feed.
      if (m.parts.some(p => p.type === "tool" && p.turn !== undefined && p.turn >= currentTurn)) {
        flush(); continue;
      }
      run.push(i);
    }
    flush();
    const next = working.map(m => ({ ...m }));
    const changedIds: string[] = [];
    const originals = new Map(sourceMessages.map(m => [m.id, m]));
    for (const indices of runs) {
      if (current <= releaseTokens) break;
      const costs = [0];
      for (const idx of indices) costs.push(costs.at(-1)! + estimateMessageTokens(working[idx], tokenizer));
      const saving = (length: number) => costs[length] - tokenizer.countTokens(buildEmergencyDigest(
        indices.slice(0, length).map(idx => originals.get(working[idx].id) ?? working[idx]), config, tokenizer,
      )) - 32;
      let length = indices.length;
      let saved = saving(length);
      if (saved <= 0) continue;
      if (current - saved <= releaseTokens) {
        // O(log n) digest construction rather than quadratic reserialization.
        let low = 1, high = length;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          if (current - saving(mid) <= releaseTokens) high = mid;
          else low = mid + 1;
        }
        length = low; saved = saving(length);
      }
      for (const idx of indices.slice(0, length)) {
        state.hardCapDroppedIds.add(next[idx].id);
        changedIds.push(next[idx].id);
        next[idx].isIgnored = true;
        droppedCount++;
      }
      current -= saved;
      tokensSaved += saved;
    }
    if (changedIds.length) recordProjectionEdit(state, changedIds,
      changedIds.map(id => `__ctx_emergency_gap_${id}`));
    working = withEmergencyGapNotices(next, state);
  }

  const fired = masked.tokensSaved > 0 || droppedCount > 0;
  if (fired) {
    state.stats.totalHardCapPasses = (state.stats.totalHardCapPasses ?? 0) + 1;
  }

  // Report the actual fallback projection, including visible gap-notice overhead.
  current = estimateContextTokens(working, tokenizer) + (config.systemPromptTokens || 0);
  return {
    messages: working,
    tokensSaved,
    droppedCount,
    offloadRequests,
    fired,
    remainingTokens: current,
    underCap: current <= hardCapTokens,
  };
}
