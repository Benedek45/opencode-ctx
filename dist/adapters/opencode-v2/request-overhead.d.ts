import type { V2Message } from "./map.js";
/**
 * Texts of messages `contextToHost` passes through unmanaged. Tool messages are
 * skipped: they are id-less too, but belong to the assistant entry they answer.
 * `trimmed` holds the remaining text of notices that lost outdated sections.
 */
export declare function unmanagedMessageTexts(messages: ReadonlyArray<V2Message>, trimmed?: ReadonlyMap<number, string>): string[];
/** One countable text per tool definition: name, description and input schema. */
export declare function toolSchemaTexts(tools: Readonly<Record<string, unknown>> | undefined): string[];
//# sourceMappingURL=request-overhead.d.ts.map