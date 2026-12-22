// PolyForm Noncommercial License 1.0.0 — see LICENSE
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, readdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildDefaultConfig } from "../core/defaults.js";
import { createInitialState } from "../types/state.js";
import type { NeutralMessage, ToolPart } from "../types/neutral.js";
import { CharTokenizer } from "../services/tokenizer.js";
import { NoopLogger } from "../services/logger.js";
import { InMemoryContentStore } from "../services/contentStore.js";
import { buildEmergencyDigest, emergencyRequests, emergencyBlockStats, emergencyDigestReserve, EMERGENCY_INVENTORY_LIMIT, EMERGENCY_USER_LIMIT } from "../core/compress/emergency.js";
import { runHardCap, HARD_CAP_RELEASE_RATIO } from "../core/strategies/hardCap.js";
import { runPipeline } from "../core/pipeline.js";
import { applyDecisions } from "../core/applyDecisions.js";
import { applyCompressionBatch, planCompressionBatch } from "../core/compress/transaction.js";
import { planCompressionCandidates } from "../core/compress/eligibility.js";
import { markProjectionRewriteApplied } from "../core/projectionEdits.js";
import { recordCacheBust } from "../core/budget/costRoi.js";
import { updateNudgeEscalation } from "../core/nudges.js";
import { commitEmergencyCompression, buildCompressionStatusTool, type CompressToolDeps } from "../adapters/opencode/tool.js";
import { loadCompressionSource, loadCompressionSummary } from "../adapters/opencode/compression-archive.js";
import { FilePersistence } from "../adapters/opencode/services.js";
import { FilesystemContentStore } from "../adapters/opencode/content-store.js";
import { stripHallucinatedTags } from "../core/tagging.js";
import { CtxPlugin } from "../adapters/opencode/plugin.js";
import type { HostMessageEntry, HostToolContext } from "../adapters/opencode/host-types.js";

const temp = tmpdir();
const tok = new CharTokenizer();
function msg(id: string, text = "work ".repeat(2000), role: NeutralMessage["role"] = "assistant"): NeutralMessage {
  return { id, role, sessionId: "emergency", createdAt: Number(id.replace(/\D/g, "")) || 0, parts: [{ type: "text", text }] };
}
function tool(id: string, name = "read", turn = 1): NeutralMessage {
  return { ...msg(id), parts: [{ type: "tool", callId: id, tool: name, turn, status: "completed",
    input: { path: `/src/${id}.ts`, command: "bun test" }, output: "result ".repeat(2000) }] };
}
const recent = () => [
  ...[0, 1, 2, 3].map(i => msg(`a${100 + i}`, "continuing")),
  msg("u104", "continue", "user"),
];
function cfg() {
  const config = buildDefaultConfig("emergency");
  config.modelContextLimit = 1_000_000; config.hardCap = 5000; config.recencyGuardTurns = 0;
  config.nudges.maskTriggerThreshold = 1e9; config.compressionRecencyRequests = 100;
  config.summarization.minNetSavingsTokens = 1e9;
  return config;
}
function host(messages: NeutralMessage[]): HostMessageEntry[] {
  return messages.map(message => ({
    info: {
      id: message.id, sessionID: "emergency", role: message.role,
      time: { created: message.createdAt, completed: message.createdAt + 1 },
      agent: "test", model: { providerID: "test", modelID: "test" },
      providerID: "test", modelID: "test", parentID: "u1", mode: "test",
      path: { cwd: "/project", root: "/project" }, cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } as HostMessageEntry["info"],
    parts: message.parts.map((part, i) => ({
      id: `${message.id}-${i}`, sessionID: "emergency", messageID: message.id,
      ...(part.type === "tool" ? { type: "tool", callID: part.callId, tool: part.tool,
        state: { status: part.status, input: part.input, output: part.output, title: part.tool, time: { start: 0, end: 1 } } }
        : part),
    })) as HostMessageEntry["parts"],
  }));
}
function harness(messages: NeutralMessage[]) {
  let state = createInitialState("emergency"); state.currentTurn = 10;
  const config = cfg();
  const entries = host(messages);
  let projected = entries;
  let saves = 0;
  let failSave = false;
  const store = new InMemoryContentStore();
  const deps: CompressToolDeps = {
    getState: () => state, setState: (_id, next) => { state = next; },
    getConfig: () => config, getRawEntries: () => entries, getProjectedEntries: () => projected,
    setProjectedEntries: (_id, next) => { projected = next; },
    persistence: { async load() { return undefined; }, async save() { if (failSave) throw new Error("injected save failure"); saves++; } },
    contentStore: store, tokenizer: tok, logger: new NoopLogger(), runExclusive: async (_id, task) => task(),
  };
  return { deps, store, entries, config, state: () => state, setState: (next: typeof state) => { state = next; },
    projected: () => projected, saves: () => saves, failSave: (value: boolean) => { failSave = value; } };
}

describe("emergency span selection and digest", () => {
  it("selects an oldest contiguous span including user messages, not priority tiers", () => {
    const state = createInitialState("emergency"); state.currentTurn = 10;
    const messages = [msg("u1", "Keep this requirement verbatim.", "user"), msg("a2"), msg("a3"), ...recent()];
    const result = runHardCap(messages, 10, cfg(), state, temp, tok);
    expect([...state.hardCapDroppedIds]).toEqual(["u1", "a2"]);
    expect(result.underCap).toBe(true);
    expect(JSON.stringify(result.messages)).toContain("EMERGENCY CONTEXT GAP");
    expect(emergencyRequests(messages, state, cfg(), tok)[0].summary).toContain("Keep this requirement verbatim.");
  });
  it("keeps protected, current-turn, running-tool and summary barriers and the recent window", () => {
    const state = createInitialState("emergency"); state.currentTurn = 10;
    const running = tool("a4"); (running.parts[0] as ToolPart).status = "running";
    const summary = { ...msg("summary"), isSummary: true };
    const messages = [msg("a0"), tool("a1", "todowrite"), tool("a2", "read", 10), summary, running, ...recent()];
    runHardCap(messages, 10, { ...cfg(), hardCap: 1 }, state, temp, tok);
    expect([...state.hardCapDroppedIds]).toEqual(["a0"]);
  });
  it("is byte stable, preserves ordered users/protections and bounds inventory and oversized users", () => {
    const config = cfg();
    config.summarization.protectedToolGlobs = ["critical"];
    config.summarization.protectedFilePathGlobs = ["/keep/*"];
    const messages = [msg("u1", "first (b999) instruction", "user"), msg("a2", "<protect>DO NOT LOSE</protect>"),
      msg("u3", "H".repeat(40_000) + "TAIL", "user"), tool("a4", "critical"), tool("a5")];
    (messages[4].parts[0] as ToolPart).input = { path: "/keep/exact" };
    for (let i = 0; i < 200; i++) messages.push(tool(`t${i}`));
    const digest = buildEmergencyDigest(messages, config, tok);
    expect(digest).toBe(buildEmergencyDigest(messages, config, tok));
    expect(digest).toContain("WITHOUT a model-written summary");
    expect(digest).toContain("/ctx-decompress <block-id>");
    expect(digest.indexOf("first (b999) instruction")).toBeLessThan(digest.indexOf("User u3:"));
    expect(digest).toContain("EMERGENCY CUT: 7236 UTF-16 code units");
    expect(digest).toContain("TAIL");
    expect(digest).toContain("<protect>DO NOT LOSE</protect>");
    expect(digest).toContain("[TOOL: critical]");
    expect(digest).toContain("/keep/exact");
    const inventory = digest.slice(digest.indexOf("Tools:"), digest.indexOf("\n\nRequired protected"));
    expect(inventory.length).toBeLessThanOrEqual(EMERGENCY_INVENTORY_LIMIT);
    expect(digest.length).toBeLessThan(EMERGENCY_USER_LIMIT + EMERGENCY_INVENTORY_LIMIT + 50_000);
  });
  it("does not discard user-only content that a preserving digest cannot shrink", () => {
    const state = createInitialState("emergency");
    const messages = Array.from({ length: 10 }, (_, i) => msg(`u${i}`, "x".repeat(2000), "user"));
    const result = runHardCap(messages, 10, { ...cfg(), hardCap: 100 }, state, temp, tok);
    expect(result.underCap).toBe(false);
    expect(state.hardCapDroppedIds.size).toBe(0);
  });
  it("frees space below the cap once it fires, so the next results do not cut again", () => {
    const state = createInitialState("emergency"); state.currentTurn = 20;
    const config = { ...cfg(), hardCap: 20_000 };
    const history = Array.from({ length: 21 }, (_, i) => msg(`a${i}`, "work ".repeat(800)));
    const messages = [...history, ...recent()];
    const first = runHardCap(messages, 20, config, state, temp, tok);
    expect(first.fired).toBe(true);
    expect(first.remainingTokens).toBeLessThanOrEqual(config.hardCap * HARD_CAP_RELEASE_RATIO);
    const dropped = state.hardCapDroppedIds.size;
    const next = applyDecisions([...messages, msg("a200", "x".repeat(8000))], state);
    expect(runHardCap(next, 21, config, state, temp, tok).fired).toBe(false);
    expect(state.hardCapDroppedIds.size).toBe(dropped);
  });
  it("covers old file edits instead of splitting the span at each one", () => {
    const state = createInitialState("emergency"); state.currentTurn = 10;
    const messages = [msg("a0"), tool("a1", "edit"), msg("a2"), tool("a3", "write"), msg("a4"), ...recent()];
    const config = { ...cfg(), hardCap: 3000 };
    expect(runHardCap(messages, 10, config, state, temp, tok).underCap).toBe(true);
    expect([...state.hardCapDroppedIds]).toEqual(["a0", "a1", "a2", "a3", "a4"]);
    const requests = emergencyRequests(messages, state, config, tok);
    expect(requests).toHaveLength(1);
    expect(requests[0].summary).toContain("edit ×1, write ×1");
    expect(requests[0].summary).toContain("/src/a1.ts");
  });
  it("finishes a committed cut with masks only, and removes more spans only above the cap", () => {
    const messages = [...Array.from({ length: 5 }, (_, i) => msg(`a${i}`)), tool("a50"), ...recent()];
    const run = (hardCap: number, resume: boolean) => {
      const state = createInitialState("emergency"); state.currentTurn = 10;
      const result = runHardCap(messages, 10, { ...cfg(), hardCap }, state, temp, tok, 0, messages, resume ? "resume" : "start");
      return { fired: result.fired, masked: state.maskDecisions.size, dropped: state.hardCapDroppedIds.size };
    };
    expect(run(17_000, false)).toEqual({ fired: false, masked: 0, dropped: 0 });
    expect(run(17_000, true)).toEqual({ fired: true, masked: 1, dropped: 0 });
    // Masking alone leaves it above the release level but under the cap.
    expect(run(14_000, true)).toEqual({ fired: true, masked: 1, dropped: 0 });
    expect(run(10_000, true).dropped).toBeGreaterThan(0);
  });
  it("uses the same emergency selection for the provider-limit pass", () => {
    const state = createInitialState("emergency"); state.currentTurn = 10;
    const config = { ...cfg(), hardCap: 1e9, modelContextLimit: 5000 };
    const messages = [msg("u1", "requirement", "user"), msg("a2", "x".repeat(40_000)), ...recent()];
    const result = runPipeline({ messages, state, config, nowMs: 1, injectContextStatus: true }, { tokenizer: tok, workspaceDir: temp });
    expect(result.emergencyRequests).toHaveLength(1);
    expect(result.estimatedTokens).toBeLessThan(config.modelContextLimit);
    expect(JSON.stringify(result.messages)).toContain("EMERGENCY CONTEXT GAP");
  });
});

describe("emergency compression transaction", () => {
  it("bypasses only quality guards, never missing anchors, overlap or partial tool lifecycles", () => {
    const state = createInitialState("emergency");
    const messages = [msg("u1", "tiny (b999)", "user"), tool("a2")];
    state.hardCapDroppedIds.add("u1"); state.hardCapDroppedIds.add("a2");
    const requests = emergencyRequests(messages, state, cfg(), tok);
    const plan = (rs = requests, ms = messages) => planCompressionBatch({ messages: ms, state, config: cfg(), tokenizer: tok, requests: rs });
    expect(plan().ok).toBe(true);
    expect(plan([{ ...requests[0], origin: undefined }]).ok).toBe(false);
    expect(plan([{ ...requests[0], startRef: "missing" }]).ok).toBe(false);
    expect(plan([...requests, ...requests]).ok).toBe(false);
    const running = structuredClone(messages); (running[1].parts[0] as ToolPart).status = "running";
    expect(plan(requests, running).ok).toBe(false);
    expect(plan(requests, [...messages, { ...tool("a2"), id: "outside" }]).ok).toBe(false);
    const applied = applyCompressionBatch({ messages, state, config: cfg(), tokenizer: tok, requests, nowMs: 1 });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(planCompressionBatch({ messages, state: applied.state, config: cfg(), tokenizer: tok, requests }).ok).toBe(false);
    expect(applied.state.stats.totalCompressRuns).toBe(0);
    expect(applied.state.hardCapDroppedIds.size).toBe(0);
  });
  it("rolls back archive/save failures, shows visible fallback, and retries successfully", async () => {
    for (const kind of ["archive", "save"]) {
      const messages = [msg("u1", "exact user", "user"), msg("a2"), ...recent()];
      const h = harness(messages);
      h.state().hardCapDroppedIds.add("u1"); h.state().hardCapDroppedIds.add("a2");
      const requests = emergencyRequests(messages, h.state(), h.config, tok);
      const write = h.store.writeWithStatus.bind(h.store);
      if (kind === "archive") h.store.writeWithStatus = async () => { throw new Error("archive offline"); };
      else h.failSave(true);
      expect(await commitEmergencyCompression(h.deps, "emergency", messages, h.entries, requests)).toBe(false);
      expect(h.state().hardCapDroppedIds.size).toBe(2);
      expect(h.state().blockRegistry.size).toBe(0);
      expect(await h.store.list()).toEqual([]);
      expect(JSON.stringify(applyDecisions(messages, h.state()))).toContain("EMERGENCY CONTEXT GAP");
      h.store.writeWithStatus = write; h.failSave(false);
      expect(await commitEmergencyCompression(h.deps, "emergency", messages, h.entries, requests)).toBe(true);
      expect(h.state().hardCapDroppedIds.size).toBe(0);
      expect(h.state().blockRegistry.get("b1")?.origin).toBe("emergency");
      expect(await h.store.list()).toHaveLength(2);
    }
  });
  it("converts scattered legacy drops atomically, idempotently, with one projection rewrite and no compliance", async () => {
    const messages = [msg("u1", "preserved user", "user"), msg("a2"), tool("barrier", "todowrite"), msg("a4"), ...recent()];
    const h = harness(messages);
    for (const id of ["u1", "a2", "a4"]) h.state().hardCapDroppedIds.add(id);
    h.state().nudgeEscalation.ignoredStreak = 3;
    const requests = emergencyRequests(messages, h.state(), h.config, tok);
    expect(requests).toHaveLength(2);
    expect(await commitEmergencyCompression(h.deps, "emergency", messages, h.entries, requests)).toBe(true);
    expect(h.state().projectionEditRevision).toBe(1);
    expect(h.state().nudgeEscalation.ignoredStreak).toBe(3);
    expect(updateNudgeEscalation("upper", h.state().stats.totalCompressRuns, h.state().nudgeEscalation, true).ignoredStreak).toBe(4);
    expect(emergencyRequests(messages, h.state(), h.config, tok)).toEqual([]);
    markProjectionRewriteApplied(h.state()); recordCacheBust(h.state(), 10);
    const next = runPipeline({ messages, state: h.state(), config: { ...h.config, hardCap: 1e9 }, nowMs: 2 }, { tokenizer: tok, workspaceDir: temp });
    expect(next.projectionEdit).toBeUndefined();
    expect(h.state().lastCacheBustTurn).toBe(10);
    const status = await buildCompressionStatusTool(h.deps).execute({}, { sessionID: "emergency" } as HostToolContext);
    expect(JSON.stringify(status)).toContain("Emergency blocks: 2");
    expect(emergencyBlockStats(h.state()).count).toBe(2);
  });
  it("retains missing legacy drop records and visibly reports unverified recovery", async () => {
    const h = harness(recent()); h.state().hardCapDroppedIds.add("missing");
    const result = runPipeline({ messages: recent(), state: h.state(), config: h.config, nowMs: 1 }, { tokenizer: tok, workspaceDir: temp });
    expect(result.state.hardCapDroppedIds.has("missing")).toBe(true);
    expect(JSON.stringify(result.messages)).toContain("recovery is not yet verified");
  });
  it("archives exact originals and supports later model recompression without retaining the mechanical digest", async () => {
    const messages = [msg("u1", "exact requirement", "user"), msg("a2"), ...recent()];
    const h = harness(messages);
    h.state().hardCapDroppedIds = new Set(["u1", "a2"]);
    await commitEmergencyCompression(h.deps, "emergency", messages, h.entries, emergencyRequests(messages, h.state(), h.config, tok));
    const block = h.state().blockRegistry.get("b1")!;
    expect(await loadCompressionSource(h.store, block.durableSourceRef!, "emergency", "b1", ["u1", "a2"])).toEqual(h.entries.slice(0, 2));
    expect(await loadCompressionSummary(h.store, block.durableSummaryRef!, "emergency", "b1")).toBe(block.summaryText);
    const config = { ...h.config, compressionRecencyRequests: 0, summarization: { ...h.config.summarization, minNetSavingsTokens: 0 } };
    const visible = applyDecisions(messages, h.state());
    expect(planCompressionCandidates(visible, h.state(), config, tok).candidates.some(c => c.messageIds.includes("__summary_b1"))).toBe(true);
    const recompressed = applyCompressionBatch({ messages: visible, state: h.state(), config, tokenizer: tok, nowMs: 2,
      requests: [{ mode: "message", messageRef: "b1", topic: "Reviewed", summary: "Model-reviewed summary preserving the requirement." }] });
    expect(recompressed.ok).toBe(true);
    if (recompressed.ok) expect(recompressed.state.blockRegistry.get("b2")?.summaryText).not.toContain("EMERGENCY CONTEXT BLOCK");
  });
  it("serializes emergency origin additively and reads historical blocks without it", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-state-"));
    try {
      const h = harness([msg("a1")]); h.state().hardCapDroppedIds.add("a1");
      await commitEmergencyCompression(h.deps, "emergency", [msg("a1")], h.entries, emergencyRequests([msg("a1")], h.state(), h.config, tok));
      const persistence = new FilePersistence(dir);
      await persistence.save("emergency", h.state());
      expect((await persistence.load("emergency"))!.blockRegistry.get("b1")!.origin).toBe("emergency");
      delete h.state().blockRegistry.get("b1")!.origin;
      await persistence.save("emergency", h.state());
      expect((await persistence.load("emergency"))!.blockRegistry.get("b1")!.origin).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("starts blocks for silently dropped legacy spans COLD and keeps new spans visible", async () => {
    const messages = [msg("u1", "old silent request", "user"), msg("a2"), tool("barrier", "todowrite"),
      msg("u4", "newly hidden request", "user"), msg("a5"), ...recent()];
    const h = harness(messages);
    for (const id of ["u1", "a2", "u4", "a5"]) h.state().hardCapDroppedIds.add(id);
    for (const id of ["u1", "a2"]) h.state().silentHardCapDroppedIds.add(id);
    const requests = emergencyRequests(messages, h.state(), h.config, tok);
    expect(requests).toHaveLength(2);
    expect(await commitEmergencyCompression(h.deps, "emergency", messages, h.entries, requests)).toBe(true);
    const [legacy, fresh] = ["b1", "b2"].map(id => h.state().blockRegistry.get(id)!);
    expect(legacy.projectionTier).toBe("cold");
    expect(fresh.projectionTier ?? "warm").toBe("warm");
    expect(h.state().silentHardCapDroppedIds.size).toBe(0);
    expect(h.state().hardCapDroppedIds.size).toBe(0);
    const projection = JSON.stringify(applyDecisions(messages, h.state(),
      { contextTiers: h.config.contextTiers, tokenizer: tok, modelContextLimit: h.config.modelContextLimit })
      .filter(message => !message.isIgnored));
    // The legacy span is one catalog line; its digest and user text stay archived.
    expect(projection).toContain("Cold context catalog");
    expect(projection).toContain("b1 | Emergency context preservation");
    expect(projection).not.toContain("old silent request");
    expect(projection).toContain("newly hidden request");
    expect(projection).not.toContain("EMERGENCY CONTEXT GAP");
    expect(await loadCompressionSummary(h.store, legacy.durableSummaryRef!, "emergency", "b1")).toContain("old silent request");
    expect(await loadCompressionSource(h.store, legacy.durableSourceRef!, "emergency", "b1", ["u1", "a2"])).toEqual(h.entries.slice(0, 2));
  });
  it("keeps silent legacy runs unannounced, deferrable and out of the digest reserve", () => {
    const messages = [msg("u1", "old silent request", "user"), msg("a2"), tool("barrier", "todowrite"),
      msg("u4", "newly hidden request", "user"), msg("a5"), ...recent()];
    const state = createInitialState("emergency"); state.currentTurn = 10;
    for (const id of ["u1", "a2", "u4", "a5"]) state.hardCapDroppedIds.add(id);
    for (const id of ["u1", "a2"]) state.silentHardCapDroppedIds.add(id);
    const config = cfg();
    expect(emergencyRequests(messages, state, config, tok).map(r => r.startRef)).toEqual(["u1", "u4"]);
    expect(emergencyRequests(messages, state, config, tok, { deferSilent: true }).map(r => r.startRef)).toEqual(["u4"]);
    const shown = applyDecisions(messages, state);
    const notices = shown.filter(m => m.id.startsWith("__ctx_emergency_gap_"));
    expect(notices.map(m => m.id)).toEqual(["__ctx_emergency_gap_u4"]);
    expect(JSON.stringify(notices)).toContain("2 messages hidden");
    // Only the run that will carry a visible digest is budgeted.
    const visibleDigest = tok.countTokens(emergencyRequests(messages, state, config, tok, { deferSilent: true })[0].summary);
    expect(emergencyDigestReserve(messages, [], state, config, tok)).toBe(visibleDigest + 32);
    // A deferred pipeline run offers only the new run and leaves the silent one recorded.
    const result = runPipeline({ messages, state, config: { ...config, hardCap: 1e9 }, nowMs: 1, deferSilentEmergency: true },
      { tokenizer: tok, workspaceDir: temp });
    expect(result.emergencyRequests.map(r => r.startRef)).toEqual(["u4"]);
    expect([...result.state.silentHardCapDroppedIds]).toEqual(["u1", "a2"]);
  });
  it("converts the spans that are present when another dropped message left the host feed", async () => {
    const messages = [msg("u1", "still here", "user"), msg("a2"), ...recent()];
    const h = harness(messages);
    for (const id of ["u1", "a2", "gone"]) h.state().hardCapDroppedIds.add(id);
    const requests = emergencyRequests(messages, h.state(), h.config, tok);
    expect(requests).toHaveLength(1);
    expect(await commitEmergencyCompression(h.deps, "emergency", messages, h.entries, requests)).toBe(true);
    expect([...h.state().hardCapDroppedIds]).toEqual(["gone"]);
    expect(h.state().blockRegistry.get("b1")?.effectiveMessageIds).toEqual(["u1", "a2"]);
    // The absent message is still reported instead of being forgotten.
    expect(JSON.stringify(applyDecisions(messages, h.state()))).toContain("absent from the current host feed");
  });
  it("treats every drop in pre-emergency state as silent and persists the remaining silent set", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-silent-"));
    try {
      const persistence = new FilePersistence(dir);
      const state = createInitialState("emergency");
      for (const id of ["a1", "a2", "a3"]) state.hardCapDroppedIds.add(id);
      state.silentHardCapDroppedIds.add("a1");
      await persistence.save("emergency", state);
      expect([...(await persistence.load("emergency"))!.silentHardCapDroppedIds]).toEqual(["a1"]);
      // State written by a version without the field: all recorded drops were silent.
      const file = join(dir, "ctx", (await readdir(join(dir, "ctx"))).find(name => name.endsWith(".json"))!);
      const raw = JSON.parse(await readFile(file, "utf8"));
      delete raw.silentHardCapDroppedIds;
      await writeFile(file, JSON.stringify(raw));
      expect([...(await new FilePersistence(dir).load("emergency"))!.silentHardCapDroppedIds].sort()).toEqual(["a1", "a2", "a3"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("real adapter emergency delivery", () => {
  it("commits before first delivery, reports emergency status and preserves the anchored suffix on refeed", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-delivery-"));
    try {
      const hooks = await CtxPlugin({}, { ctx: { storagePath: dir, hardCap: 5000, recencyGuardTurns: 0 } }) as Record<string, any>;
      const messages = host([msg("u1", "Keep the requirement.", "user"), msg("a2", "x".repeat(40_000)), ...recent()]);
      const out = { messages: structuredClone(messages) };
      await hooks["experimental.chat.messages.transform"]({}, out);
      const persistence = new FilePersistence(dir);
      const state = (await persistence.load("emergency"))!;
      expect(state.blockRegistry.get("b1")?.origin).toBe("emergency");
      expect(state.hardCapDroppedIds.size).toBe(0);
      expect(state.stats.totalCompressRuns).toBe(0);
      expect(state.projectionEditRevision).toBe(state.projectionEditAppliedRevision);
      expect(state.hasRecordedCacheBust).toBe(true);
      expect(state.stats.totalTurns).toBe(1);
      expect(JSON.stringify(out.messages)).toContain("EMERGENCY CONTEXT BLOCK");
      expect(JSON.stringify(out.messages)).toContain("Emergency blocks: 1");
      expect(JSON.stringify(out.messages)).not.toContain("EMERGENCY CONTEXT GAP");
      // Tool-loop tail, not a new user: identical anchored suffix after the
      // first emergency projection has been durably delivered.
      const again = { messages: [...structuredClone(messages), ...host([msg("a200", "latest result")])] };
      await hooks["experimental.chat.messages.transform"]({}, again);
      const second = (await persistence.load("emergency"))!;
      expect(second.contextTokenMetrics.anchoredStatus?.text).toBe(state.contextTokenMetrics.anchoredStatus?.text);
      expect(second.projectionEditRevision).toBe(state.projectionEditRevision);
      expect(second.lastCacheBustTurn).toBe(state.lastCacheBustTurn);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("leaves silent legacy drops untouched until the storage purge completes, then converts them COLD", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-legacy-"));
    try {
      // State as an older version wrote it: drops recorded, no silent-set field.
      const legacy = createInitialState("emergency");
      for (const id of ["u1", "a2"]) legacy.hardCapDroppedIds.add(id);
      await new FilePersistence(dir).save("emergency", legacy);
      const file = join(dir, "ctx", (await readdir(join(dir, "ctx"))).find(name => name.endsWith(".json"))!);
      const raw = JSON.parse(await readFile(file, "utf8"));
      delete raw.silentHardCapDroppedIds;
      await writeFile(file, JSON.stringify(raw));
      // A live publisher's marker keeps the purge incomplete for as long as it exists.
      const store = new FilesystemContentStore(dir);
      await store.write({ id: "legacy-output", data: "old archive", metadata: { sessionId: "other", kind: "tool-output" } });
      const marker = join(dir, "content-blobs", "legacy-output.pending");
      await writeFile(marker, JSON.stringify({ pid: process.pid }));
      const past = new Date(Date.now() - 700_000); await utimes(marker, past, past);
      await expect(store.purgeLegacyArchives()).rejects.toThrow("legacy publications remain");

      const hooks = await CtxPlugin({}, { ctx: { storagePath: dir, recencyGuardTurns: 0 } }) as Record<string, any>;
      const messages = host([msg("u1", "Keep the old requirement.", "user"), msg("a2", "x".repeat(40_000)), ...recent()]);
      const first = { messages: structuredClone(messages) };
      await hooks["experimental.chat.messages.transform"]({}, first);
      const persistence = new FilePersistence(dir);
      const waiting = (await persistence.load("emergency"))!;
      expect(waiting.blockRegistry.size).toBe(0);
      expect([...waiting.silentHardCapDroppedIds].sort()).toEqual(["a2", "u1"]);
      expect(JSON.stringify(first.messages)).not.toContain("Keep the old requirement.");
      expect(JSON.stringify(first.messages)).not.toContain("EMERGENCY CONTEXT");

      await rm(marker);
      await store.purgeLegacyArchives();
      const second = { messages: structuredClone(messages) };
      await hooks["experimental.chat.messages.transform"]({}, second);
      const converted = (await persistence.load("emergency"))!;
      const block = converted.blockRegistry.get("b1")!;
      expect(block.origin).toBe("emergency");
      expect(block.projectionTier).toBe("cold");
      expect(converted.hardCapDroppedIds.size).toBe(0);
      expect(converted.silentHardCapDroppedIds.size).toBe(0);
      expect(converted.stats.totalCompressRuns).toBe(0);
      const delivered = JSON.stringify(second.messages);
      expect(delivered).toContain("b1 | Emergency context preservation");
      expect(second.messages.at(-1)).toEqual(first.messages.at(-1)); // Same user request keeps its original status.
      expect(delivered).not.toContain("Keep the old requirement.");
      expect(delivered).not.toContain("EMERGENCY CONTEXT GAP");
      // The digest and the exact originals are in the archive.
      expect(await loadCompressionSummary(store, block.durableSummaryRef!, "emergency", "b1")).toContain("Keep the old requirement.");
      expect((await loadCompressionSource(store, block.durableSourceRef!, "emergency", "b1", ["u1", "a2"])).map(entry => entry.info.id)).toEqual(["u1", "a2"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("rewrites the prompt rarely during a long tool loop at the cap", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-loop-"));
    try {
      const hooks = await CtxPlugin({}, { ctx: { storagePath: dir, hardCap: 72_000, recencyGuardTurns: 0,
        monitor: { enabled: false } } }) as Record<string, any>;
      const history = [msg("u1", "Do the task.", "user")];
      let sent: string[] = [];
      const rewrittenAt: number[] = [];
      for (let step = 2; step < 82; step++) {
        history.push(step % 2 ? tool(`a${step}`, "bash", step) : msg(`a${step}`, `step ${step} ` + "note ".repeat(400)));
        const out = { messages: host(structuredClone(history)) };
        await hooks["experimental.chat.messages.transform"]({}, out);
        const now = out.messages.map(entry => JSON.stringify(entry));
        if (sent.some((text, i) => now[i] !== text)) rewrittenAt.push(step);
        sent = now;
      }
      // Stopping at the cap itself rewrote the prompt on 37 of these 80 requests.
      expect(rewrittenAt.length).toBeGreaterThan(0);
      expect(rewrittenAt.length).toBeLessThanOrEqual(12);
      expect(rewrittenAt.every((step, i) => i === 0 || step - rewrittenAt[i - 1] >= 5)).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("keeps the preview's tool masks when the same cut commits emergency blocks", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-resume-"));
    try {
      const hooks = await CtxPlugin({}, { ctx: { storagePath: dir, hardCap: 72_000, recencyGuardTurns: 0,
        monitor: { enabled: false } } }) as Record<string, any>;
      // Old enough to mask, but inside the window whose messages are never removed.
      const large = tool("a50", "bash");
      (large.parts[0] as ToolPart).output = Array.from({ length: 1200 }, (_, i) => `result ${i}`).join("\n");
      const messages = [msg("u1", "Do the task.", "user"),
        ...Array.from({ length: 18 }, (_, i) => msg(`a${i + 2}`)), large, ...recent().slice(0, 3)];
      const out = { messages: host(messages) };
      await hooks["experimental.chat.messages.transform"]({}, out);
      const text = JSON.stringify(out.messages);
      expect(text).toContain("EMERGENCY CONTEXT BLOCK");
      expect(text).not.toContain("EMERGENCY CONTEXT GAP");
      expect(text).toContain('"callID":"a50"');
      expect(text).not.toContain("result 5\\n");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("archive failure delivers a visible gap and the next repaired request commits a real block", async () => {
    const parent = await mkdtemp(join(temp, "hardcap-retry-"));
    const storagePath = join(parent, "blocked");
    try {
      await writeFile(storagePath, "injected filesystem blocker");
      const hooks = await CtxPlugin({}, { ctx: { storagePath, hardCap: 5000, recencyGuardTurns: 0 } }) as Record<string, any>;
      const messages = host([msg("u1", "Keep this user.", "user"), msg("a2", "x".repeat(40_000)), ...recent()]);
      const failed = { messages: structuredClone(messages) };
      await hooks["experimental.chat.messages.transform"]({}, failed);
      expect(JSON.stringify(failed.messages)).toContain("EMERGENCY CONTEXT GAP");
      expect(JSON.stringify(failed.messages)).not.toContain("Exact originals are durably archived");
      await rm(storagePath);
      const retry = { messages: structuredClone(messages) };
      await hooks["experimental.chat.messages.transform"]({}, retry);
      expect(JSON.stringify(retry.messages)).toContain("EMERGENCY CONTEXT BLOCK");
      expect(JSON.stringify(retry.messages)).not.toContain("EMERGENCY CONTEXT GAP");
      const state = (await new FilePersistence(storagePath).load("emergency"))!;
      expect(state.hardCapDroppedIds.size).toBe(0);
      expect(state.blockRegistry.size).toBe(1);
    } finally { await rm(parent, { recursive: true, force: true }); }
  });
  it("/ctx-decompress restores an emergency block's archived sources after host compaction", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-decompress-"));
    try {
      const persistence = new FilePersistence(dir);
      const seed = createInitialState("emergency");
      seed.hardCapDroppedIds = new Set(["u1", "a2"]);
      await persistence.save("emergency", seed);
      const hooks = await CtxPlugin({}, { ctx: { storagePath: dir, hardCap: 1e9, recencyGuardTurns: 0 } }) as Record<string, any>;
      const messages = host([msg("u1", "Restore this exact user.", "user"), msg("a2", "EXACT ORIGINAL ASSISTANT"), ...recent()]);
      await hooks["experimental.chat.messages.transform"]({}, { messages: structuredClone(messages) });
      const block = (await persistence.load("emergency"))!.blockRegistry.get("b1")!;
      expect(block.origin).toBe("emergency");
      const compacted = messages.slice(2);
      await hooks["experimental.chat.messages.transform"]({}, { messages: structuredClone(compacted) });
      const command = { parts: [] as HostMessageEntry["parts"] };
      await hooks["command.execute.before"]({ command: "ctx-decompress", sessionID: "emergency", arguments: "b1" }, command);
      expect(JSON.stringify(command.parts)).toContain("restored block b1 from its durable source archive");
      const restored = { messages: structuredClone(compacted) };
      await hooks["experimental.chat.messages.transform"]({}, restored);
      for (const original of messages.slice(0, 2)) {
        const actual = restored.messages.find(m => m.info.id === original.info.id)!;
        expect(actual.info).toEqual(original.info);
        const text = actual.parts.find(p => p.type === "text") as { text: string };
        expect(stripHallucinatedTags(text.text)).toBe((original.parts[0] as { text: string }).text);
      }
      expect(restored.messages.some(m => m.info.id === "__summary_b1")).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("restoring over cap creates one new block on the next request, never a command loop", async () => {
    const dir = await mkdtemp(join(temp, "hardcap-recap-"));
    try {
      const hooks = await CtxPlugin({}, { ctx: { storagePath: dir, hardCap: 5000, recencyGuardTurns: 0 } }) as Record<string, any>;
      const messages = host([msg("u1", "preserve", "user"), msg("a2", "x".repeat(40_000)), ...recent()]);
      await hooks["experimental.chat.messages.transform"]({}, { messages: structuredClone(messages) });
      await hooks["command.execute.before"]({ command: "ctx-decompress", sessionID: "emergency", arguments: "b1" }, { parts: [] });
      const persistence = new FilePersistence(dir);
      expect((await persistence.load("emergency"))!.blockRegistry.size).toBe(1);
      await hooks["experimental.chat.messages.transform"]({}, { messages: structuredClone(messages) });
      const state = (await persistence.load("emergency"))!;
      expect(state.blockRegistry.size).toBe(2);
      expect(state.blockRegistry.get("b1")!.active).toBe(false);
      expect(state.blockRegistry.get("b2")!.origin).toBe("emergency");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("retiring old emergency digests", () => {
  function longSession(blockCount: number) {
    const sources = Array.from({ length: blockCount }, (_, i) => msg(`s${i + 1}`, "source"));
    const messages = [...sources, ...recent()];
    const state = createInitialState("emergency");
    state.currentTurn = 50;
    for (let i = 1; i <= blockCount; i++) {
      state.blockRegistry.set(`b${i}`, {
        blockId: `b${i}`, origin: "emergency", topic: "Emergency context preservation", runId: "r1", mode: "range",
        startRef: "", endRef: "", anchorMessageId: `s${i}`, active: true, consumed: false, deactivatedByUser: false,
        includedBlockIds: [], consumedBlockIds: [], parentBlockIds: [], directMessageIds: [`s${i}`],
        effectiveMessageIds: [`s${i}`], sourceMessageIds: [`s${i}`], directToolCallIds: [], effectiveToolCallIds: [],
        sourceTokens: 9000, summaryTokens: 1000, netTokens: 8000, tokens: 1000,
        summaryText: `digest-${i} `.padEnd(4000, "x"), durableSourceRef: `source-${i}`, durableSummaryRef: `summary-${i}`,
        projectionTier: "warm", createdAt: i, updatedAt: i, createdAtTurn: i, updatedAtTurn: i,
      });
    }
    const config = cfg();
    config.modelContextLimit = 100_000;
    config.contextTiers = { ...config.contextTiers, warmBudgetMode: "advisory", ageDemotionEnabled: false };
    const run = (hardCap: number) => runPipeline(
      { messages, state, config: { ...config, hardCap }, nowMs: 1000 }, { tokenizer: tok, workspaceDir: temp });
    const tier = (id: string) => state.blockRegistry.get(id)!.projectionTier;
    return { state, run, tier };
  }
  const visible = (messages: NeutralMessage[]) => JSON.stringify(messages.filter(message => !message.isIgnored));

  it("moves old digests into one catalog line before cutting any conversation", () => {
    const { state, run, tier } = longSession(10);
    const result = run(8000);
    expect(tier("b1")).toBe("cold");
    expect(tier("b10")).toBe("warm");
    expect(result.hardCapFired).toBe(true);
    expect(state.hardCapDroppedIds.size).toBe(0);
    const text = visible(result.messages);
    expect(text).toMatch(/b1\.\.b\d+ \| Emergency context preservation \| turns 1-\d+ \| \d+ blocks, \d+ sources/);
    expect(text).not.toContain("digest-1 ");
    expect(text).toContain("digest-10 ");
    // Nothing further moves while the context stays below the cap.
    expect(visible(run(8000).messages)).toBe(text);
  });
  it("leaves digests alone below the cap and never retires a promoted or unarchived one", () => {
    const calm = longSession(10);
    calm.run(50_000);
    expect(calm.tier("b1")).toBe("warm");
    const { state, run, tier } = longSession(10);
    state.blockRegistry.get("b2")!.updatedAtTurn = 40;
    delete state.blockRegistry.get("b3")!.durableSummaryRef;
    run(8000);
    expect(tier("b1")).toBe("cold");
    expect(tier("b2")).toBe("warm");
    expect(tier("b3")).toBe("warm");
  });
});
