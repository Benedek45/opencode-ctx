// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Neutral message model: host-agnostic shapes used throughout the pure core.
// No host SDK imports allowed here.

/** Token usage breakdown for a single message or turn. */
export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Role of a message in the conversation. */
export type MessageRole = "user" | "assistant" | "system" | "tool";

/** Status of a tool call. */
export type ToolStatus = "pending" | "running" | "completed" | "error";

// ── Part types ──────────────────────────────────────────────────────────────

export interface TextPart {
  type: "text";
  text: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
}

export interface StepStartPart {
  type: "step-start";
  label?: string;
}

export interface ToolPart {
  type: "tool";
  callId: string;
  tool: string;
  status: ToolStatus;
  input: unknown;
  output?: string;
  /** Absolute path to offloaded output on disk (set by observationMask). */
  sourcePath?: string;
  /** The provider request coordinate when this tool result was produced. */
  turn?: number;
}

export interface SummaryBlockPart {
  type: "summary-block";
  /** Stable block identifier, e.g. "b1", "b2". */
  blockId: string;
  text: string;
}

export interface ImagePart {
  type: "image";
  /** One-based ordinal within the original message, including already described images. */
  index: number;
  /** Adapter projection key, never interpreted by the core. */
  partId: string;
  description?: string;
}

export type NeutralPart =
  | TextPart
  | ReasoningPart
  | StepStartPart
  | ToolPart
  | SummaryBlockPart
  | ImagePart;

// ── Message ──────────────────────────────────────────────────────────────────

/**
 * A single message in the neutral conversation model.
 * The `id` is the stable raw ID (e.g. "m0001"); `ref` is the short ref
 * assigned by the tagging stage (e.g. "m0001" or a block ref "b1").
 */
export interface NeutralMessage {
  /** Stable raw message ID, e.g. "m0001". */
  id: string;
  /** Short ref assigned by tagging (may differ from id for summary blocks). */
  ref?: string;
  role: MessageRole;
  sessionId: string;
  createdAt: number; // Unix ms
  /** Provider request coordinate, when known from raw history. */
  turn?: number;
  /** True if this message is a compression summary block. */
  isSummary?: boolean;
  /** True if this message has been logically removed from the context window. */
  isIgnored?: boolean;
  /** True for a dashboard-authored replacement that has no raw host message. */
  isManualReplacement?: boolean;
  /** Tail placeholder for a response the provider has not generated yet. */
  isInFlight?: boolean;
  imageBlockId?: string;
  /** Ref header for image-only messages with no existing text part. */
  imageRefTag?: string;
  parts: NeutralPart[];
  tokens?: TokenUsage;
}
