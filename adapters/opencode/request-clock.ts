// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Advance only on raw feeds. A tool result is age zero on its first outbound
// request; the next completed assistant proves that request already saw it.

import { isRealAssistant, isRealUser } from "../../core/requests.js";
import { INITIAL_REQUEST_REUSE, type CoreState } from "../../types/state.js";
import type { PipelineInput } from "../../types/adapter.js";
import type { HostMessageEntry } from "./host-types.js";

export function isCtxSummaryEntry(entry: HostMessageEntry): boolean {
  return entry.info.id.startsWith("__summary_b") ||
    (entry.info.role === "user" && entry.info.agent === "ctx-compress");
}

export function isHostSummary(entry: HostMessageEntry): boolean {
  return isCtxSummaryEntry(entry) ||
    (entry.info.role === "assistant" && entry.info.summary === true) ||
    entry.parts.some(part => part.type === "compaction");
}

export function isHostUser(entry: HostMessageEntry): boolean {
  return entry.info.role === "user" &&
    isRealUser({ role: "user", id: entry.info.id, isSummary: isHostSummary(entry) });
}

export function isHostAssistant(entry: HostMessageEntry): boolean {
  return entry.info.role === "assistant" &&
    isRealAssistant({ role: "assistant", id: entry.info.id, isSummary: isHostSummary(entry) });
}

export function assistantInputUsage(entry: HostMessageEntry): number {
  if (entry.info.role !== "assistant") return 0;
  const { input, cache } = entry.info.tokens;
  return input + cache.read + cache.write;
}

/** Locate the last real entry that will precede the response to this request. */
export function requestPlacement(
  entries: readonly HostMessageEntry[], state: CoreState,
): PipelineInput["request"] {
  const tail = [...entries].reverse().find(entry => entry.info.id !== state.turnBasis?.pendingAssistantId
    && (isHostUser(entry) || isHostAssistant(entry)));
  if (!tail) return undefined;
  const { info } = tail;
  if (info.role === "user") return { id: info.id, userMessageId: info.id };
  return { id: info.id };
}

export function isAssistantStub(entry: HostMessageEntry): boolean {
  if (entry.info.role !== "assistant" || assistantInputUsage(entry) > 0) return false;
  if (entry.info.ctxInFlight !== undefined) return entry.info.ctxInFlight;
  if (entry.info.time.completed !== undefined || entry.info.finish !== undefined) return false;
  return !entry.parts.some(part => part.type === "step-finish" || part.type === "tool" ||
    (part.type === "text" && (part as { text?: string }).text?.trim()));
}

function observe(entries: readonly HostMessageEntry[]) {
  const real = entries.filter(entry => isHostUser(entry) || isHostAssistant(entry));
  const tail = real.at(-1);
  const pendingAssistantId = tail && isHostAssistant(tail) && isAssistantStub(tail) ? tail.info.id : undefined;
  const assistants = new Set(real.filter(entry => entry.info.role === "assistant" &&
    entry.info.id !== pendingAssistantId).map(entry => entry.info.id));
  return { real, assistants, pendingAssistantId };
}

/** Positional coordinates for an entire feed with no earlier raw-feed history. */
export function requestTurns(entries: readonly HostMessageEntry[]): Map<string, number> {
  const { assistants } = observe(entries);
  let turn = 0;
  return new Map(entries.map(({ info }) => [info.id, assistants.has(info.id) ? ++turn : turn]));
}

function migrateLegacyClock(entries: readonly HostMessageEntry[], state: CoreState): void {
  const legacy = state.turnBasis;
  const oldTurns = new Map(legacy?.messageTurns);
  const users = entries.filter(isHostUser);
  const priorUserCount = Math.max(0, state.currentTurn - users.length);
  const positions = requestTurns(entries);
  const current = positions.get(entries.at(-1)?.info.id ?? "") ?? 0;
  const rebased = new Map<number, number>();
  users.forEach(({ info }, index) => {
    const old = oldTurns.get(info.id) ?? (!legacy ? priorUserCount + index + 1 : undefined);
    if (old !== undefined) rebased.set(old, positions.get(info.id)!);
  });
  if ((!legacy && priorUserCount === 0) || users.some(({ info }) => oldTurns.get(info.id) === 1)) {
    rebased.set(0, 0);
  }
  const stamp = (old: number) => rebased.get(old) ?? current;
  for (const block of state.blockRegistry.values()) {
    block.updatedAtTurn = stamp(block.updatedAtTurn ?? block.createdAtTurn);
    block.createdAtTurn = stamp(block.createdAtTurn);
  }
  for (const lease of state.temporaryRetrievals.values()) {
    lease.activatedAtTurn = stamp(lease.activatedAtTurn);
    lease.expiresAtTurn = stamp(lease.expiresAtTurn);
  }
  for (const index of [state.messageIndex, state.compressionIndex]) {
    for (const item of index.values()) {
      if (item.maskedAt !== undefined) item.maskedAt = stamp(item.maskedAt);
    }
  }
  state.nudges.turnNudgeAnchors = new Set([...state.nudges.turnNudgeAnchors].map(stamp));
  state.lastCacheBustTurn = state.hasRecordedCacheBust ? stamp(state.lastCacheBustTurn) : 0;
  state.lastMaskingPassTurn = state.stats.totalMaskingPasses > 0 || state.lastMaskingPassTurn > 0
    ? stamp(state.lastMaskingPassTurn) : 0;
  if (state.importedContext) state.importedContext.importedAtTurn = stamp(state.importedContext.importedAtTurn);
  if (state.nudgeEscalation.lastAttempt) {
    state.nudgeEscalation.lastAttempt.turn = stamp(state.nudgeEscalation.lastAttempt.turn);
  }
  // User-turn streaks and reuse estimates are not counts of provider requests.
  state.nudgeEscalation.ignoredStreak = 0;
  state.eTurnsEstimate = INITIAL_REQUEST_REUSE;
  delete state.contextTokenMetrics.pendingCalibration;
  state.turnClock = "request";
  state.turnBasis = undefined;
  state.currentTurn = 0;
}

export function advanceTurnBasis(entries: readonly HostMessageEntry[], state: CoreState): void {
  const { real, assistants, pendingAssistantId: observedStub } = observe(entries);
  if (state.turnClock !== "request") {
    if (real.length === 0) return; // A synthetic-only feed contains no migration evidence.
    migrateLegacyClock(entries, state);
  }
  const before = state.turnBasis;
  const prior = new Map(before?.messageTurns);
  // An incomplete view of an already counted assistant cannot uncount it.
  const pendingAssistantId = observedStub && prior.has(observedStub) && before?.pendingAssistantId !== observedStub
    ? undefined : observedStub;
  const latestVisibleAssistant = [...assistants].at(-1);
  const latestAssistantId = before?.latestAssistantId;
  // A pending assistant is a valid bridge only after it becomes a response.
  let overlap = real.length - 1;
  while (overlap >= 0 && (!prior.has(real[overlap].info.id) || real[overlap].info.id === before?.pendingAssistantId)) overlap--;
  const appended = new Set(real.slice(overlap + 1)
    .map(entry => entry.info.id).filter(id => assistants.has(id) && (!prior.has(id) || id === before?.pendingAssistantId)));
  if (before && overlap < 0 && !appended.has(before.pendingAssistantId ?? "")) {
    // Disjoint views can skip arbitrary elapsed requests. Count only the new
    // tail and keep the rest fresh, rather than inventing ages.
    appended.clear();
    if (latestVisibleAssistant && !prior.has(latestVisibleAssistant)) appended.add(latestVisibleAssistant);
  }
  let turn = state.currentTurn;
  state.currentTurn += appended.size;
  let anchor = latestAssistantId;
  const messageTurns = new Map<string, number>();
  const firstNewId = real[overlap + 1]?.info.id;
  const disjoint = before && overlap < 0 && !appended.has(before.pendingAssistantId ?? "");
  let newTail = !before;
  for (const { info } of entries) {
    if (info.id === firstNewId) newTail = true;
    if (appended.has(info.id)) {
      turn++;
      anchor = info.id;
    }
    const oldTurn = info.id === before?.pendingAssistantId ? undefined : prior.get(info.id);
    messageTurns.set(info.id, oldTurn ?? (newTail && !disjoint ? turn : state.currentTurn));
  }
  if (anchor && !messageTurns.has(anchor)) messageTurns.set(anchor, prior.get(anchor) ?? state.currentTurn);
  state.turnBasis = { latestAssistantId: anchor, pendingAssistantId, messageTurns: [...messageTurns] };
}
