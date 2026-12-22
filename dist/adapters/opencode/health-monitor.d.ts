import type { CoreState } from "../../types/state.js";
export type HealthFailure = "unmanaged-request" | "unsaved-state" | "failed-archive";
export type HealthCode = HealthFailure | "prompt-rewrite" | "cache-miss" | "frequent-pruning" | "estimate-off" | "uncounted-text" | "lost-edit" | "repeated-cuts" | "missing-archive" | "slow";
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
/** Changes whenever a decision that may rewrite already sent messages changes. */
export declare function decisionStamp(state: CoreState): string;
export declare class HealthMonitor {
    private readonly onFinding;
    private readonly now;
    private readonly startedAt;
    private requests;
    private readonly sessions;
    private readonly findings;
    private readonly announcedAt;
    private readonly pending;
    constructor(onFinding?: (finding: HealthFinding) => void, now?: () => number);
    /** Record the pruning and compression decisions behind the next prompt. */
    decisions(sessionId: string, stamp: string): void;
    /** Compare a delivered prompt with the previous one of the same chat. */
    sent(sessionId: string, prompt: SentPrompt): void;
    /** Check the provider's token report for the latest prompt. */
    usage(sessionId: string, tokens: {
        input: number;
        cache: {
            read: number;
            write: number;
        };
    }): void;
    /** Compare the calibrated estimate of a request with the provider's count. */
    estimate(sessionId: string, sample: {
        expected: number;
        actual: number;
        ratio: number;
        samples: number;
    }): void;
    /** Compare the size the plugin counted with the messages it handed to the host. */
    delivered(sessionId: string, sample: {
        counted: number;
        sent: number;
    }): void;
    /** The hard cap removed messages without a model-written summary. */
    cut(sessionId: string): void;
    /** True at most once per hour and chat. */
    archiveCheckDue(sessionId: string): boolean;
    archives(sessionId: string, checked: number, missing: number): void;
    timing(sessionId: string, run: {
        slow: boolean;
        elapsedMs: number;
        messages: number;
    }): void;
    failure(sessionId: string, kind: HealthFailure): void;
    /** Chats with findings the user has not been told about. */
    pendingSessions(): string[];
    /** Hand over the unannounced findings of these chats; each is returned once. */
    take(sessionIds: readonly string[]): HealthFinding[];
    /** Text for /ctx-health: findings of every chat, the asking chat first. */
    report(sessionId: string): string;
    private session;
    private raise;
}
/** Note shown in the chat when something was noticed. */
export declare function healthNote(findings: readonly HealthFinding[], chatId: string): string;
/** One monitor per storage root, shared by all plugin instances of the process. */
export declare function healthMonitor(storageRoot: string, onFinding?: (finding: HealthFinding) => void): HealthMonitor;
//# sourceMappingURL=health-monitor.d.ts.map