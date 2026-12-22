// PolyForm Noncommercial License 1.0.0 — see LICENSE

import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advanceTurnBasis, toNeutral } from "../adapters/opencode/map.js";
import { FilePersistence } from "../adapters/opencode/services.js";
import type { HostMessageEntry } from "../adapters/opencode/host-types.js";
import { createInitialState, type BlockMetadata } from "../types/state.js";

function entry(id: string, role: "user" | "assistant", withTool = false): HostMessageEntry {
  const info: HostMessageEntry["info"] = role === "user" ? {
    id, role, sessionID: "clock", time: { created: 0 }, agent: "code", model: { modelID: "m", providerID: "p" },
  } : {
    id, role, sessionID: "clock", time: { created: 0 }, parentID: "u1", providerID: "p", modelID: "m",
    mode: "code", path: { cwd: "/tmp", root: "/tmp" }, cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  const identity = { id: `${id}_part`, sessionID: "clock", messageID: id };
  return {
    info,
    parts: withTool ? [{
      ...identity, type: "tool", callID: id, tool: "read",
      state: { status: "completed", input: {}, output: `output ${id}`, title: "", time: { start: 0, end: 1 } },
    }] : [{ ...identity, type: "text", text: id }],
  };
}

describe("provider request coordinates", () => {
  it("counts completed responses once and protects the first send with or without a stub", () => {
    const state = createInitialState("clock");
    const user = entry("u1", "user");
    const first = entry("a1", "assistant", true);
    const next = entry("a2", "assistant", true);
    const stub = { ...next, parts: [] };
    advanceTurnBasis([user, first], state);
    expect(state.currentTurn).toBe(1);
    advanceTurnBasis([user, first, stub], state);
    expect(state.currentTurn).toBe(1);
    expect(state.turnBasis?.pendingAssistantId).toBe("a2");
    expect(toNeutral([first, stub], state).map(m => [m.turn, m.isInFlight])).toEqual([[1, undefined], [1, true]]);
    advanceTurnBasis([first, next], state); // Compaction can remove the user and retain only the tool loop.
    expect(state.currentTurn).toBe(2);
    const messages = toNeutral([user, first, next, entry("__ctx_import_0", "assistant", true)], state);
    expect(messages.map(m => m.turn)).toEqual([2, 1, 2, 2]);
    expect(messages.flatMap(m => m.parts).flatMap(p => p.type === "tool" ? [p.turn] : [])).toEqual([1, 2, 2]);
    advanceTurnBasis([stub], state); // A partial view cannot uncount a known ID.
    expect(state.turnBasis?.pendingAssistantId).toBeUndefined();
    advanceTurnBasis([next], state);
    advanceTurnBasis([next, entry("__summary_b1", "assistant"), entry("__manual_1", "assistant")], state);
    expect(state.currentTurn).toBe(2);
  });

  it("rebases a legacy sidecar once, preserving mask decisions and the full archive graph", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ctx-request-migration-"));
    try {
      const store = new FilePersistence(dir);
      const state = createInitialState("clock");
      delete state.turnClock;
      state.currentTurn = 5;
      state.turnBasis = { latestUserId: "u5", messageTurns: [["u3", 3], ["u5", 5]] };
      state.hasRecordedCacheBust = true;
      state.lastCacheBustTurn = 3;
      state.lastMaskingPassTurn = 5;
      state.nudges.turnNudgeAnchors = new Set([3, 5]);
      state.nudgeEscalation = { ignoredStreak: 7, compressRunsAtLastCheck: 0,
        lastAttempt: { turn: 3, outcome: "rejected", codes: ["guard"] } };
      state.importedContext = { version: 1, importedAtTurn: 1, seedRef: "seed", bundleDigest: "a".repeat(64) };
      state.blockRegistry.set("b1", { blockId: "b1", active: true, consumed: false, createdAtTurn: 3, updatedAtTurn: 5,
        effectiveMessageIds: ["a3"], durableSourceRef: "source", durableSummaryRef: "summary", summaryText: "Exact summary",
        projectionTier: "warm" } as BlockMetadata);
      state.maskDecisions.set("a3", "original decision");
      state.messageIndex.set("a3", { masked: true, offloaded: false, maskedAt: 5, messageId: "a3" });
      state.eTurnsEstimate = 3;
      await store.save("clock", state);
      const restored = (await store.load("clock"))!;
      expect(restored.turnClock).toBeUndefined();
      // Older leases were deliberately process-local and are never reloaded.
      restored.temporaryRetrievals.set("b1", { blockId: "b1", mode: "summary", tokenCost: 1,
        activatedAtTurn: 5, expiresAtTurn: 8 });
      const raw = [
        entry("a0", "assistant"), entry("u3", "user"), entry("a1", "assistant"), entry("a2", "assistant"),
        entry("u5", "user"), entry("a3", "assistant", true), entry("__ctx_import_1", "assistant"),
      ];
      advanceTurnBasis(raw, restored);
      expect(restored.turnClock).toBe("request");
      expect(restored.currentTurn).toBe(4);
      expect(restored.lastCacheBustTurn).toBe(1);
      expect(restored.lastMaskingPassTurn).toBe(3);
      expect(restored.nudges.turnNudgeAnchors).toEqual(new Set([1, 3]));
      expect(restored.nudgeEscalation.lastAttempt?.turn).toBe(1);
      expect(restored.nudgeEscalation.ignoredStreak).toBe(0);
      expect(restored.importedContext?.importedAtTurn).toBe(4);
      expect(restored.temporaryRetrievals.get("b1")).toEqual({
        blockId: "b1", mode: "summary", tokenCost: 1, activatedAtTurn: 3, expiresAtTurn: 4,
      });
      expect(restored.blockRegistry.get("b1")).toEqual({ ...state.blockRegistry.get("b1")!, createdAtTurn: 1, updatedAtTurn: 3 });
      expect(restored.maskDecisions).toEqual(state.maskDecisions);
      expect(restored.messageIndex.get("a3")?.maskedAt).toBe(3);
      expect(restored.eTurnsEstimate).toBe(20);
      restored.temporaryRetrievals.clear();
      await store.save("clock", restored);
      const refeed = (await store.load("clock"))!;
      advanceTurnBasis(raw, refeed);
      expect(refeed).toEqual(restored);

      const filename = join(dir, "ctx", (await readdir(join(dir, "ctx"))).find(name => name.endsWith(".json"))!);
      const invalid = JSON.parse(await readFile(filename, "utf8"));
      invalid.turnBasis.messageTurns[0][1] = -1;
      await writeFile(filename, JSON.stringify(invalid));
      await expect(store.load("clock")).rejects.toThrow("cannot load persisted session");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
