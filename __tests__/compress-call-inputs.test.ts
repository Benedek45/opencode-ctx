import { describe, expect, it } from "bun:test";
import type { NeutralMessage, ToolPart } from "../types/neutral.js";
import { createInitialState } from "../types/state.js";
import { applyDecisions } from "../core/applyDecisions.js";
import {
  elideCommittedCompressInput, elidedReasoningMessageIds, isCommittedCompressTurn, supersededCompressCallIds,
} from "../core/compress/callInputs.js";
import { applyNeutral, toNeutral } from "../adapters/opencode/map.js";
import type { HostMessageEntry } from "../adapters/opencode/host-types.js";
import { contextFromHost, contextToHost, type V2Message } from "../adapters/opencode-v2/map.js";

const longSummary = "Detailed summary text. ".repeat(200);

function call(overrides: Partial<ToolPart>): ToolPart {
  return {
    type: "tool", callId: "call-1", tool: "compress", status: "completed",
    input: { topic: "Topic", content: [
      { startId: "m1", endId: "m4", summary: longSummary, topic: "A" },
      { startId: "m6", endId: "m9", summary: longSummary, rewriteBlockIds: ["b2"] },
    ], promoteBlockIds: [], demoteBlockIds: ["b3"] },
    output: "Compressed 2 target(s) into block(s): b5, b6. Topic: Topic",
    ...overrides,
  };
}

function messageWith(part: ToolPart): NeutralMessage {
  return { id: "msg-1", ref: "m10", role: "assistant", sessionId: "s", createdAt: 0, parts: [
    { type: "reasoning", text: "thinking" } as never, part,
  ] };
}

describe("committed compress call inputs", () => {
  it("replaces each summary with a pointer to its block and keeps the other fields", () => {
    const result = elideCommittedCompressInput(call({}));
    expect(result.input).toEqual({ topic: "Topic", content: [
      { startId: "m1", endId: "m4", summary: "[summary stored in block b5]", topic: "A" },
      { startId: "m6", endId: "m9", summary: "[summary stored in block b6]", rewriteBlockIds: ["b2"] },
    ], promoteBlockIds: [], demoteBlockIds: ["b3"] });
    expect(result.output).toBe(call({}).output);
  });

  it("uses a generic pointer when the block list does not line up with the items", () => {
    const result = elideCommittedCompressInput(call({ output: "Compressed 71 messages into [Compressed conversation section]." }));
    const content = (result.input as { content: Array<{ summary: string }> }).content;
    expect(content.map(item => item.summary)).toEqual([
      "[summary stored in a compression block]", "[summary stored in a compression block]",
    ]);
  });

  it("replaces image descriptions of compress_message calls", () => {
    const part = call({ tool: "compress_message", input: { content: [
      { messageId: "m3", images: [{ index: 1, description: "A long description of a chart." }] },
    ] }, output: "Compressed 1 target(s) into block(s): b9. Topic: Image descriptions" });
    expect(elideCommittedCompressInput(part).input).toEqual({ content: [
      { messageId: "m3", images: [{ index: 1, description: "[image description stored in block b9]" }] },
    ] });
  });

  it("leaves rejected, running and unrelated calls untouched", () => {
    for (const part of [
      call({ output: "compression rejected; nothing was changed\n[0] recent-range" }),
      call({ status: "running", output: undefined }),
      call({ status: "error", output: "boom" }),
      call({ tool: "read" }),
    ]) expect(elideCommittedCompressInput(part)).toBe(part);
  });

  it("handles content sent as a JSON string and keeps it a string", () => {
    const part = call({ input: { topic: "T", content: JSON.stringify([{ startId: "m1", endId: "m2", summary: longSummary }]) },
      output: "Compressed 1 target(s) into block(s): b181. Topic: T" });
    const result = elideCommittedCompressInput(part);
    const content = (result.input as { content: string }).content;
    expect(typeof content).toBe("string");
    expect(JSON.parse(content)).toEqual([{ startId: "m1", endId: "m2", summary: "[summary stored in block b181]" }]);
    expect(elideCommittedCompressInput(result)).toBe(result);
  });

  it("drops rejected call text only after a later call committed", () => {
    const rejected = call({ callId: "rej", output: "compression rejected; nothing was changed\n[0] recent-range" });
    const errored = call({ callId: "err", status: "error", output: "boom" });
    const committed = call({ callId: "ok" });
    const at = (id: string, part: ToolPart): NeutralMessage => ({ ...messageWith(part), id });
    expect([...supersededCompressCallIds([at("1", rejected), at("2", errored)])]).toEqual([]);
    expect([...supersededCompressCallIds([at("1", rejected), at("2", errored), at("3", committed), at("4", { ...rejected, callId: "late" })])])
      .toEqual(["rej", "err"]);
    const state = createInitialState("s");
    state.blockRegistry.set("b5", { blockId: "b5", active: false, consumed: false,
      sourceMessageIds: [], directMessageIds: [], effectiveMessageIds: [] } as never);
    const projected = applyDecisions([at("1", rejected), at("2", committed), at("3", { ...rejected, callId: "late" })], state);
    const summaries = projected.map(message => {
      const tool = message.parts.find(part => part.type === "tool") as ToolPart;
      return (tool.input as { content: Array<{ summary: string }> }).content[0].summary;
    });
    expect(summaries).toEqual(["[omitted: this call did not create a block]", "[summary stored in block b5]", longSummary]);
  });

  it("is idempotent and applied by applyDecisions on every re-feed", () => {
    const once = elideCommittedCompressInput(call({}));
    expect(elideCommittedCompressInput(once)).toBe(once);
    const state = createInitialState("s");
    state.blockRegistry.set("b5", { blockId: "b5", active: false, consumed: false,
      sourceMessageIds: [], directMessageIds: [], effectiveMessageIds: [] } as never);
    const first = applyDecisions([messageWith(call({}))], state);
    const second = applyDecisions([messageWith(call({}))], state);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    const tool = first[0].parts.find(part => part.type === "tool") as ToolPart;
    expect(JSON.stringify(tool.input)).not.toContain("Detailed summary text");
    expect(first[0].parts[0]).toEqual({ type: "reasoning", text: "thinking" } as never);
  });
});

describe("reasoning of committed compress turns", () => {
  const user = (id: string, createdAt: number): NeutralMessage =>
    ({ id, role: "user", sessionId: "s", createdAt, parts: [{ type: "text", text: "go on" }] });
  const assistant = (id: string, createdAt: number, ...parts: NeutralMessage["parts"]): NeutralMessage =>
    ({ id, role: "assistant", sessionId: "s", createdAt, parts });
  const reasoning = { type: "reasoning", text: "deciding what to summarize" } as const;

  function history(): NeutralMessage[] {
    return [
      user("u1", 1),
      assistant("a1", 2, reasoning, call({ callId: "c1" })),
      assistant("a2", 3, reasoning, call({ callId: "c2" }), call({ callId: "c3", tool: "read", output: "file" })),
      assistant("a3", 4, reasoning, call({ callId: "c4", output: "compression rejected; nothing was changed" })),
      assistant("a4", 5, reasoning, { type: "text", text: "Done." }),
      user("u2", 6),
      assistant("a5", 7, reasoning, call({ callId: "c5" })),
    ];
  }

  it("selects only earlier turns whose tool calls all committed", () => {
    expect([...elidedReasoningMessageIds(history())]).toEqual(["a1"]);
    expect(isCommittedCompressTurn(assistant("x", 0, call({})))).toBe(false);
  });

  it("holds the boundary at an earlier user message until the prefix is rewritten", () => {
    const later = [...history(), user("u3", 8), assistant("a6", 9, reasoning)];
    expect([...elidedReasoningMessageIds(later, "u2")]).toEqual(["a1"]);
    expect([...elidedReasoningMessageIds(later, "u3")]).toEqual(["a1", "a5"]);
    expect([...elidedReasoningMessageIds(later, "gone")]).toEqual(["a1", "a5"]);
  });

  // A committed call always has its block in the registry; without one applyDecisions takes its fast path.
  function stateWithBlock() {
    const state = createInitialState("s");
    state.blockRegistry.set("b5", { blockId: "b5", active: false, consumed: false,
      sourceMessageIds: [], directMessageIds: [], effectiveMessageIds: [] } as never);
    return state;
  }

  it("drops that reasoning in the projection and keeps every other part", () => {
    const state = stateWithBlock();
    const projected = applyDecisions(history(), state);
    const byId = new Map(projected.map(message => [message.id, message]));
    expect(byId.get("a1")!.parts.map(part => part.type)).toEqual(["tool"]);
    for (const id of ["a2", "a3", "a4", "a5"]) expect(byId.get(id)!.parts[0]).toEqual(reasoning as never);
    expect(JSON.stringify(applyDecisions(history(), state))).toBe(JSON.stringify(projected));
  });

  it("removes the host reasoning parts of an elided turn", () => {
    const part = (id: string, type: string, extra: Record<string, unknown>) =>
      ({ id, sessionID: "s", messageID: "a1", type, ...extra });
    const original = [{
      info: { id: "a1", sessionID: "s", role: "assistant", time: { created: 2 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      parts: [
        part("p1", "reasoning", { text: "deciding what to summarize" }),
        part("p2", "tool", { callID: "c1", tool: "compress", state: { status: "completed", input: {}, output: "Compressed 1 " } }),
      ],
    }] as never as HostMessageEntry[];
    const neutral = applyDecisions([user("u0", 1), ...toNeutral(original), user("u1", 3)], stateWithBlock())
      .filter(message => message.id === "a1");
    expect(applyNeutral(original, neutral)[0].parts.map(p => p.type)).toEqual(["tool"]);
    const kept = toNeutral(original);
    expect(applyNeutral(original, kept)[0].parts.map(p => p.type)).toEqual(["reasoning", "tool"]);
  });

  it("sends the pointers to the provider, not only to the token count", () => {
    const history = [
      { id: "msg_u0", role: "user", content: [{ type: "text", text: "go on" }] },
      { id: "msg_a1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "compress", input: call({}).input }] },
      { role: "tool", content: [{ type: "tool-result", id: "c1", name: "compress", result: { type: "text", value: call({}).output } }] },
      { id: "msg_u1", role: "user", content: [{ type: "text", text: "next" }] },
    ] as never as V2Message[];
    const plan = contextToHost(history, { sessionID: "s" });
    const sent = contextFromHost(applyNeutral(plan.entries, applyDecisions(toNeutral(plan.entries), stateWithBlock())), plan);
    expect(sent.map(message => message.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(JSON.stringify(sent)).not.toContain("Detailed summary text");
    expect((sent[1].content as never as Array<{ input: unknown }>)[0].input).toEqual(elideCommittedCompressInput(call({})).input);
    expect(JSON.stringify(history)).toContain("Detailed summary text");
  });
});
