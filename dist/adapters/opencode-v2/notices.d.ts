import type { ContextPlan, V2Message } from "./map.js";
/**
 * Remaining text of every notice that lost outdated sections, by message index.
 * An empty text means the whole message is outdated.
 */
export declare function trimNotices(messages: ReadonlyArray<V2Message>, hidden: ReadonlySet<string>): Map<number, string>;
/** The plan with trimmed notices; untouched messages keep their identity. */
export declare function withTrimmedNotices(plan: ContextPlan, trimmed: ReadonlyMap<number, string>): ContextPlan;
//# sourceMappingURL=notices.d.ts.map