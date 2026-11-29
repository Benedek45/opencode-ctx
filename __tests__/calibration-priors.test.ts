// PolyForm Noncommercial License 1.0.0 — see LICENSE
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CalibrationPriors, calibrationPriorsFile, PRIOR_MIN_BASE_TOKENS, PRIOR_MIN_SAMPLES,
} from "../adapters/opencode/calibration-priors.js";
import { CtxPlugin } from "../adapters/opencode/plugin.js";
import { FilePersistence } from "../adapters/opencode/services.js";
import type { HostMessageEntry, MessagesTransformOutput } from "../adapters/opencode/host-types.js";

const roots: string[] = [];
async function root(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ctx-calibration-priors-"));
  roots.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const KEY = "anthropic\u0000claude-test";
const DAY = 24 * 60 * 60 * 1000;

describe("calibration priors", () => {
  it("keeps only measurements from large, repeatedly sampled requests", async () => {
    const priors = new CalibrationPriors(calibrationPriorsFile(await root()));
    expect(priors.record(KEY, 1.6, PRIOR_MIN_SAMPLES - 1, 300_000)).toBe(false);
    expect(priors.record(KEY, 1.6, PRIOR_MIN_SAMPLES, PRIOR_MIN_BASE_TOKENS - 1)).toBe(false);
    expect(priors.record(KEY, Number.NaN, PRIOR_MIN_SAMPLES, 300_000)).toBe(false);
    expect(priors.get(KEY)).toBeUndefined();
    expect(priors.record(KEY, 1.6, PRIOR_MIN_SAMPLES, 300_000)).toBe(true);
    expect(priors.get(KEY)).toBe(1.6);
  });

  it("prefers the measurement taken at the largest request until it goes stale", async () => {
    let now = 1_000_000;
    const priors = new CalibrationPriors(calibrationPriorsFile(await root()), () => now);
    expect(priors.record(KEY, 1.5, 5, 400_000)).toBe(true);
    // A much smaller request has a more inflated ratio and must not replace it.
    expect(priors.record(KEY, 2.4, 5, 120_000)).toBe(false);
    // The same value at a similar size is not rewritten.
    expect(priors.record(KEY, 1.505, 6, 410_000)).toBe(false);
    expect(priors.record(KEY, 1.45, 7, 380_000)).toBe(true);
    expect(priors.get(KEY)).toBe(1.45);
    now += 31 * DAY;
    expect(priors.record(KEY, 2.0, 5, 120_000)).toBe(true);
    expect(priors.get(KEY)).toBe(2.0);
  });

  it("persists owner-only, survives a new instance, and merges another writer's models", async () => {
    const file = calibrationPriorsFile(await root());
    const first = new CalibrationPriors(file, () => 10);
    const second = new CalibrationPriors(file, () => 20);
    expect(first.get(KEY)).toBeUndefined();
    expect(second.get("openai\u0000gpt-test")).toBeUndefined();
    first.record(KEY, 1.6, 4, 300_000);
    second.record("openai\u0000gpt-test", 1.1, 4, 200_000);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const reopened = new CalibrationPriors(file);
    expect(reopened.get(KEY)).toBe(1.6);
    expect(reopened.get("openai\u0000gpt-test")).toBe(1.1);
  });

  it("ignores a corrupt or foreign file and reports the problem without throwing", async () => {
    const file = calibrationPriorsFile(await root());
    await writeFile(file, "{not json");
    const errors: unknown[] = [];
    const priors = new CalibrationPriors(file, Date.now, error => errors.push(error));
    expect(priors.get(KEY)).toBeUndefined();
    expect(errors).toHaveLength(1);
    await writeFile(file, JSON.stringify({ version: 1, models: { [KEY]: { ratio: 99, baseTokens: 1, updatedAt: 1 }, ok: { ratio: 1.2, baseTokens: 200_000, updatedAt: 1 } } }));
    const filtered = new CalibrationPriors(file);
    expect(filtered.get(KEY)).toBeUndefined();
    expect(filtered.get("ok")).toBe(1.2);
    expect(priors.record(KEY, 1.3, 4, 200_000)).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8")).models[KEY].ratio).toBe(1.3);
  });
});

describe("calibration priors in the plugin", () => {
  let seq = 0;
  function user(sessionId: string, text: string): HostMessageEntry {
    const id = `prior-msg-${String(++seq).padStart(4, "0")}`;
    return {
      info: { id, sessionID: sessionId, role: "user", time: { created: seq }, agent: "build",
        model: { providerID: "anthropic", modelID: "claude-test" } },
      parts: [{ id: `${id}-p`, sessionID: sessionId, messageID: id, type: "text", text }],
    };
  }
  function assistant(sessionId: string, parentID: string, inputTokens: number): HostMessageEntry {
    const id = `prior-msg-${String(++seq).padStart(4, "0")}`;
    return {
      info: { id, sessionID: sessionId, role: "assistant", time: { created: seq }, parentID,
        providerID: "anthropic", modelID: "claude-test", mode: "build", path: { cwd: "/tmp", root: "/tmp" },
        cost: 0, tokens: { input: inputTokens, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
      parts: [{ id: `${id}-p`, sessionID: sessionId, messageID: id, type: "text", text: "ok" }],
    } as HostMessageEntry;
  }

  it("starts a new session from another session's measurement and replaces it with its own", async () => {
    const storagePath = await root();
    const hooks = await CtxPlugin({}, { ctx: {
      storagePath, tokenizer: "char",
      automation: { automaticPruning: false, modelCompression: true },
    } }) as Record<string, unknown>;
    const transform = hooks["experimental.chat.messages.transform"] as (
      input: { sessionID?: string }, output: MessagesTransformOutput
    ) => Promise<void>;
    const persistence = new FilePersistence(storagePath);

    // Session one: three large requests whose provider usage is 1.5x the estimate.
    const first = "prior-session-one";
    const history: HostMessageEntry[] = [user(first, "x".repeat(4 * 150_000))];
    for (let round = 0; round < PRIOR_MIN_SAMPLES; round++) {
      await transform({ sessionID: first }, { messages: history.map(entry => structuredClone(entry)) });
      const pending = (await persistence.load(first))!.contextTokenMetrics.pendingCalibration!;
      history.push(assistant(first, pending.requestMessageId, Math.round(pending.baseEstimatedTokens * 1.5)),
        user(first, `follow up ${round}`));
    }
    await transform({ sessionID: first }, { messages: history.map(entry => structuredClone(entry)) });
    const learned = (await persistence.load(first))!.tokenCalibration;
    expect(learned.sampleCount).toBe(PRIOR_MIN_SAMPLES);
    expect(learned.ratio).toBeCloseTo(1.5, 5);
    expect(learned.seeded).toBeUndefined();

    // Session two meets the same model for the first time.
    const second = "prior-session-two";
    const opening = user(second, "y".repeat(4 * 50_000));
    await transform({ sessionID: second }, { messages: [structuredClone(opening)] });
    let state = (await persistence.load(second))!;
    expect(state.tokenCalibration).toEqual({ ratio: learned.ratio, sampleCount: 1, modelKey: KEY, seeded: true });

    // Its first own provider report replaces the borrowed ratio outright.
    const pending = state.contextTokenMetrics.pendingCalibration!;
    await transform({ sessionID: second }, { messages: [
      structuredClone(opening),
      assistant(second, pending.requestMessageId, Math.round(pending.baseEstimatedTokens * 1.2)),
      user(second, "next"),
    ] });
    state = (await persistence.load(second))!;
    expect(state.tokenCalibration.seeded).toBeUndefined();
    expect(state.tokenCalibration.sampleCount).toBe(1);
    expect(state.tokenCalibration.ratio).toBeCloseTo(1.2, 5);
  });
});
