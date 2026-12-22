// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Watches the plugin's own behaviour and tells the user when it looks like a bug.
//
// The checks compare what the plugin sent and estimated with what the provider
// reported, so a fault shows up without knowing its cause. Findings live in memory
// and in the log. Nothing here may change a request.
import type { CoreState } from "../../types/state.js";

export type HealthFailure = "unmanaged-request" | "unsaved-state" | "failed-archive";
export type HealthCode = HealthFailure
  | "prompt-rewrite" | "cache-miss" | "frequent-pruning" | "estimate-off"
  | "uncounted-text" | "lost-edit" | "repeated-cuts" | "missing-archive" | "slow";

export interface HealthFinding {
  code: HealthCode;
  sessionId: string;
  title: string;
  detail: string;
  count: number;
  lastAt: number;
}

export interface SentPrompt {
  model: string;
  /** Latest user message. */
  turn: string | undefined;
  /** Digest of the system prompt and tool definitions, which the host controls. */
  head: string;
  /** One digest per delivered message, in order. */
  messages: readonly string[];
}

/** How a prompt differs from the start of the one before it. */
type PromptChange = "none" | "host" | "planned" | "unexplained";

interface SentRecord extends SentPrompt {
  at: number;
  stamp: string;
  change?: PromptChange;
  /** Input tokens of the previous request while its cache should still be alive. */
  previousTotal?: number;
  total?: number;
}

interface SessionHealth {
  stamp: string;
  sent?: SentRecord;
  readsCache: boolean;
  rewrites: boolean[];
  cache: Array<"hit" | PromptChange>;
  estimates: boolean[];
  lostEdits: boolean[];
  slow: boolean[];
  cuts: number[];
  archivesCheckedAt: number;
}

const CACHE_LIFETIME_MS = 5 * 60_000;
const CACHE_MIN_TOKENS = 40_000;
const CACHE_HIT_SHARE = 0.85;
const CUT_WINDOW_MS = 30 * 60_000;
const ARCHIVE_CHECK_INTERVAL_MS = 60 * 60_000;
/** A calibrated ratio above this means text is missing from the estimate, not a tokenizer mismatch. */
const MAX_PLAUSIBLE_RATIO = 2.5;
/** The same problem is announced once per chat and period, and at most hourly over all chats. */
const CHAT_QUIET_MS = 6 * 60 * 60_000;
const CODE_QUIET_MS = 60 * 60_000;
const MAX_SESSIONS = 64;
const MAX_FINDINGS = 100;

const FAILURES: Record<HealthFailure, [title: string, detail: string]> = {
  "unmanaged-request": ["A request was sent without context management.",
    "The plugin failed while preparing it, so the full history was sent. The error is in ctx.log."],
  "unsaved-state": ["The plugin could not save its state for this chat.",
    "Recent compressions may be lost on restart. The error is in ctx.log."],
  "failed-archive": ["Messages were cut from the context but could not be archived.",
    "The plugin retries on the next request. The error is in ctx.log."],
};

function remember<T>(list: T[], value: T, limit: number): void {
  list.push(value);
  if (list.length > limit) list.shift();
}

/** Re-insert as newest and drop the oldest entries beyond the limit. */
function setNewest<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value as K);
}

const countTrue = (list: readonly boolean[]) => list.filter(Boolean).length;
const thousands = (tokens: number) => `${Math.round(tokens / 1000)}k`;
const localTime = (at: number) => new Date(at).toLocaleString("sv-SE").slice(0, 16);

/** Changes whenever a decision that may rewrite already sent messages changes. */
export function decisionStamp(state: CoreState): string {
  const blocks = [...state.blockRegistry.values()]
    .map(block => `${block.blockId}${block.active ?? !block.consumed ? "+" : "-"}${block.projectionTier ?? "warm"}`);
  return [
    state.lastCacheBustTurn, state.projectionEditRevision, state.maskDecisions.size, state.dedupDecisions.size,
    state.nearDupeDecisions.size, state.staleErrorDecisions.size, state.hardCapDroppedIds.size,
    state.messageIndex.size, state.temporaryRetrievals.size, state.prefixReset?.count ?? 0, ...blocks,
  ].join("|");
}

export class HealthMonitor {
  private readonly startedAt: number;
  private requests = 0;
  private readonly sessions = new Map<string, SessionHealth>();
  private readonly findings = new Map<string, HealthFinding>();
  private readonly announcedAt = new Map<string, number>();
  private readonly pending = new Set<string>();

  constructor(
    private readonly onFinding: (finding: HealthFinding) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  /** Record the pruning and compression decisions behind the next prompt. */
  decisions(sessionId: string, stamp: string): void {
    this.session(sessionId).stamp = stamp;
  }

  /** Compare a delivered prompt with the previous one of the same chat. */
  sent(sessionId: string, prompt: SentPrompt): void {
    this.requests++;
    const session = this.session(sessionId);
    const previous = session.sent;
    const current: SentRecord = { ...prompt, at: this.now(), stamp: session.stamp };
    session.sent = current;
    if (!previous || !prompt.turn || previous.model !== prompt.model) return;
    // A shorter prompt with another latest user message is an undone or edited turn.
    if (previous.turn !== prompt.turn && prompt.messages.length < previous.messages.length) return;

    const changedAt = previous.messages.findIndex((digest, index) => prompt.messages[index] !== digest);
    if (previous.head !== prompt.head) current.change = "host";
    else if (changedAt === -1) current.change = "none";
    else current.change = previous.stamp === current.stamp ? "unexplained" : "planned";
    if (current.at - previous.at < CACHE_LIFETIME_MS) current.previousTotal = previous.total;

    remember(session.rewrites, current.change === "unexplained", 20);
    const rewrites = countTrue(session.rewrites);
    if (current.change === "unexplained" && rewrites >= 3) {
      this.raise(sessionId, "prompt-rewrite", "The plugin keeps changing messages it has already sent.",
        `${rewrites} of the last ${session.rewrites.length} requests, most recently at message ${changedAt + 1} of ${previous.messages.length}. ` +
        "No compression or pruning explains it, and it wastes the provider cache. This is probably a plugin bug.");
    }
  }

  /** Check the provider's token report for the latest prompt. */
  usage(sessionId: string, tokens: { input: number; cache: { read: number; write: number } }): void {
    const session = this.sessions.get(sessionId);
    const sent = session?.sent;
    if (!session || !sent || sent.total !== undefined) return;
    const read = tokens.cache?.read ?? 0;
    const total = tokens.input + read + (tokens.cache?.write ?? 0);
    if (!(total > 0)) return;
    sent.total = total;
    // Some providers never report cache reads; that is not a miss.
    session.readsCache ||= read > 0;
    const { change, previousTotal = 0 } = sent;
    if (!session.readsCache || change === undefined || previousTotal < CACHE_MIN_TOKENS) return;

    const hit = read >= previousTotal * CACHE_HIT_SHARE;
    remember(session.cache, hit ? "hit" : change, 10);
    if (hit || change === "unexplained") return; // `sent` reports unexplained rewrites
    const checked = session.cache.length;
    if (change === "planned") {
      const planned = session.cache.filter(result => result === "planned").length;
      if (planned >= 6) {
        this.raise(sessionId, "frequent-pruning", "The plugin prunes so often that the provider cache is rarely reused.",
          `${planned} of the last ${checked} checked requests. Pruning should happen in larger, rarer steps.`);
      }
      return;
    }
    const missed = session.cache.filter(result => result === "none" || result === "host").length;
    if (missed >= 3) {
      this.raise(sessionId, "cache-miss", "The provider cache was not reused.",
        `${missed} of the last ${checked} checked requests; the latest read ${thousands(read)} of ${thousands(previousTotal)} tokens. ` + (change === "host"
          ? "OpenCode changed the system prompt or tools in between."
          : "The plugin sent the earlier messages unchanged, so the provider, OpenCode or another plugin is the likelier cause."));
    }
  }

  /** Compare the calibrated estimate of a request with the provider's count. */
  estimate(sessionId: string, sample: { expected: number; actual: number; ratio: number; samples: number }): void {
    const { expected, actual, ratio, samples } = sample;
    if (samples < 5 || actual < CACHE_MIN_TOKENS) return;
    const session = this.session(sessionId);
    const off = Math.abs(actual - expected) > Math.max(20_000, actual * 0.35);
    remember(session.estimates, off, 6);
    if (ratio > MAX_PLAUSIBLE_RATIO) {
      this.raise(sessionId, "uncounted-text", "Requests contain text the plugin does not count.",
        `The provider counts about ${ratio.toFixed(1)}x the plugin's own estimate. Compression can start too late or cut too much.`);
    } else if (off && countTrue(session.estimates) >= 4) {
      this.raise(sessionId, "estimate-off", "The plugin's size estimate is far from the real request size.",
        `Latest request: ${thousands(expected)} estimated, ${thousands(actual)} reported by the provider.`);
    }
  }

  /** Compare the size the plugin counted with the messages it handed to the host. */
  delivered(sessionId: string, sample: { counted: number; sent: number }): void {
    const { counted, sent } = sample;
    const session = this.session(sessionId);
    remember(session.lostEdits, counted > 0 && sent - counted > Math.max(5_000, sent * 0.05), 3);
    if (countTrue(session.lostEdits) === 3) {
      this.raise(sessionId, "lost-edit", "Some text the plugin removed is still being sent.",
        `Latest request: ${thousands(counted)} counted, ${thousands(sent)} sent.`);
    }
  }

  /** The hard cap removed messages without a model-written summary. */
  cut(sessionId: string): void {
    const session = this.session(sessionId);
    const at = this.now();
    session.cuts = [...session.cuts.filter(time => at - time < CUT_WINDOW_MS), at];
    if (session.cuts.length >= 3) {
      this.raise(sessionId, "repeated-cuts", "Emergency cuts keep removing messages from the context.",
        `${session.cuts.length} times in 30 minutes. The model is not compressing in time, or the size limit is wrong. The originals are archived.`);
    }
  }

  /** True at most once per hour and chat. */
  archiveCheckDue(sessionId: string): boolean {
    const session = this.session(sessionId);
    const at = this.now();
    if (at - session.archivesCheckedAt < ARCHIVE_CHECK_INTERVAL_MS) return false;
    session.archivesCheckedAt = at;
    return true;
  }

  archives(sessionId: string, checked: number, missing: number): void {
    if (missing > 0) {
      this.raise(sessionId, "missing-archive", "Archived originals of compressed messages are missing.",
        `${missing} of ${checked} archive files were not found, so those blocks cannot be fully restored.`);
    }
  }

  timing(sessionId: string, run: { slow: boolean; elapsedMs: number; messages: number }): void {
    const session = this.session(sessionId);
    remember(session.slow, run.slow, 10);
    const slow = countTrue(session.slow);
    if (run.slow && slow >= 3) {
      this.raise(sessionId, "slow", "The plugin delays requests in this chat.",
        `${slow} of the last ${session.slow.length} requests waited over 5 seconds, the latest ${(run.elapsedMs / 1000).toFixed(1)} s. ` +
        `The chat has ${run.messages} stored messages; with many thousands, a new chat is faster.`);
    }
  }

  failure(sessionId: string, kind: HealthFailure): void {
    // What was delivered is uncertain, so the next prompt has nothing to compare with.
    this.session(sessionId).sent = undefined;
    this.raise(sessionId, kind, ...FAILURES[kind]);
  }

  /** Chats with findings the user has not been told about. */
  pendingSessions(): string[] {
    return [...new Set([...this.pending].map(key => this.findings.get(key)?.sessionId))]
      .filter((id): id is string => id !== undefined);
  }

  /** Hand over the unannounced findings of these chats; each is returned once. */
  take(sessionIds: readonly string[]): HealthFinding[] {
    const taken: HealthFinding[] = [];
    for (const key of [...this.pending]) {
      const finding = this.findings.get(key);
      if (finding && !sessionIds.includes(finding.sessionId)) continue;
      this.pending.delete(key);
      if (finding) taken.push(finding);
    }
    return taken;
  }

  /** Text for /ctx-health: findings of every chat, the asking chat first. */
  report(sessionId: string): string {
    const here = (finding: HealthFinding) => Number(finding.sessionId === sessionId);
    const findings = [...this.findings.values()].sort((a, b) => here(b) - here(a) || b.lastAt - a.lastAt);
    const cache = this.sessions.get(sessionId)?.cache ?? [];
    return [
      `ctx health: ${findings.length === 0 ? "no problems noticed" : `${findings.length} possible problem${findings.length === 1 ? "" : "s"}`}` +
        ` in ${this.requests} requests since ${localTime(this.startedAt)}.`,
      ...(cache.length > 0
        ? [`This chat reused the provider cache on ${cache.filter(result => result === "hit").length} of its last ${cache.length} checked requests.`] : []),
      ...findings.slice(0, 10).flatMap((finding, index) => [
        "", `${index + 1}. ${finding.title}`, `   ${finding.detail}`,
        `   ${here(finding) ? "This chat" : `Chat ${finding.sessionId}`}, noticed ${finding.count}x, last at ${localTime(finding.lastAt)}.`,
      ]),
    ].join("\n");
  }

  private session(sessionId: string): SessionHealth {
    const session = this.sessions.get(sessionId) ?? {
      stamp: "", readsCache: false, rewrites: [], cache: [], estimates: [], lostEdits: [], slow: [], cuts: [], archivesCheckedAt: -Infinity,
    };
    setNewest(this.sessions, sessionId, session, MAX_SESSIONS);
    return session;
  }

  private raise(sessionId: string, code: HealthCode, title: string, detail: string): void {
    const at = this.now();
    const key = `${sessionId}\0${code}`;
    const finding = { code, sessionId, title, detail, count: (this.findings.get(key)?.count ?? 0) + 1, lastAt: at };
    setNewest(this.findings, key, finding, MAX_FINDINGS);
    const since = (name: string) => at - (this.announcedAt.get(name) ?? -Infinity);
    if (since(key) < CHAT_QUIET_MS || since(code) < CODE_QUIET_MS) return;
    setNewest(this.announcedAt, key, at, MAX_FINDINGS);
    setNewest(this.announcedAt, code, at, MAX_FINDINGS);
    this.pending.add(key);
    this.onFinding(finding);
  }
}

/** Note shown in the chat when something was noticed. */
export function healthNote(findings: readonly HealthFinding[], chatId: string): string {
  return [
    "The context manager (ctx) plugin noticed a possible problem with itself:",
    "",
    ...findings.map(finding => `- ${finding.title} ${finding.detail}${finding.sessionId === chatId ? "" : ` (subagent chat ${finding.sessionId})`}`),
    "",
    "Run /ctx-health for the full report. This is a note for the user; the assistant does not need to act on it.",
  ].join("\n");
}

const monitors = new Map<string, HealthMonitor>();

/** One monitor per storage root, shared by all plugin instances of the process. */
export function healthMonitor(storageRoot: string, onFinding?: (finding: HealthFinding) => void): HealthMonitor {
  let monitor = monitors.get(storageRoot);
  if (!monitor) monitors.set(storageRoot, monitor = new HealthMonitor(onFinding));
  return monitor;
}
