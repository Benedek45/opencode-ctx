import { type CoreState } from "../../types/state.js";
import type { PipelineInput } from "../../types/adapter.js";
import type { HostMessageEntry } from "./host-types.js";
export declare function isCtxSummaryEntry(entry: HostMessageEntry): boolean;
export declare function isHostSummary(entry: HostMessageEntry): boolean;
export declare function isHostUser(entry: HostMessageEntry): boolean;
export declare function isHostAssistant(entry: HostMessageEntry): boolean;
export declare function assistantInputUsage(entry: HostMessageEntry): number;
/** Locate the last real entry that will precede the response to this request. */
export declare function requestPlacement(entries: readonly HostMessageEntry[], state: CoreState): PipelineInput["request"];
export declare function isAssistantStub(entry: HostMessageEntry): boolean;
/** Positional coordinates for an entire feed with no earlier raw-feed history. */
export declare function requestTurns(entries: readonly HostMessageEntry[]): Map<string, number>;
export declare function advanceTurnBasis(entries: readonly HostMessageEntry[], state: CoreState): void;
//# sourceMappingURL=request-clock.d.ts.map