// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Self-monitoring: which observations count as a possible plugin bug.

import { describe, expect, it } from "bun:test";
import { validateMonitor } from "../adapters/opencode/config.js";
import { HealthMonitor, healthNote, type HealthFinding } from "../adapters/opencode/health-monitor.js";

const ID = "ses_a";

function setup() {
  const clock = { now: 1_000_000 };
  const raised: HealthFinding[] = [];
  const monitor = new HealthMonitor(finding => raised.push(finding), () => clock.now);
  let previous = 0;
  /** One tool step: the prompt that was sent and what the provider reported for it. */
  const step = (messages: string[], options: { read?: number; total?: number; head?: string; turn?: string; gapMs?: number } = {}) => {
    clock.now += options.gapMs ?? 10_000;
    monitor.sent(ID, { model: "p/m", turn: options.turn ?? "u1", head: options.head ?? "head", messages });
    const total = options.total ?? 100_000;
    const read = options.read ?? previous;
    monitor.usage(ID, { input: total - read, cache: { read, write: 0 } });
    previous = total;
  };
  return { clock, monitor, raised, step, codes: () => raised.map(finding => finding.code) };
}

const history = (length: number, prefix = "m") => Array.from({ length }, (_, index) => `${prefix}${index}`);

describe("HealthMonitor", () => {
  it("stays quiet through a healthy loop, a compression, a new turn and an expired cache", () => {
    const { monitor, step, codes } = setup();
    for (let i = 1; i <= 8; i++) step(history(i));
    monitor.decisions(ID, "one block");
    step(["summary", "m7", "m8"], { read: 5_000 });
    step(["summary", "m7", "m8", "m9"]);
    const chat = ["summary", "m7", "m8", "m9"];
    for (let i = 0; i < 4; i++) step([...chat, ...history(i + 1, "question")], { turn: `next ${i}` });
    // Undone messages: the prompt gets shorter and another user message is the latest.
    for (let i = 3; i >= 0; i--) step([...chat.slice(0, i + 1), `edited ${i}`], { read: 0, turn: `undo ${i}` });
    for (let i = 0; i < 4; i++) step(history(i + 1, "late"), { read: 0, turn: "u9", gapMs: 6 * 60_000 });
    expect(codes()).toEqual([]);
    expect(monitor.report(ID)).toContain("no problems noticed");
  });

  it("reports sent messages that keep changing, once per quiet period", () => {
    const { clock, monitor, step, codes } = setup();
    // A status note that moves to the newest message on every request.
    const moving = (count: number, from = 1) => {
      for (let i = from; i < from + count; i++) step([...history(i), `m${i}+note`], { read: 1_000 });
    };
    moving(3);
    expect(codes()).toEqual([]);
    moving(10, 4);
    expect(codes()).toEqual(["prompt-rewrite"]);
    const [finding] = monitor.take([ID]);
    expect(finding.detail).toContain("probably a plugin bug");
    expect(monitor.take([ID])).toEqual([]);
    expect(monitor.report(ID)).toContain("1 possible problem ");

    clock.now += 7 * 60 * 60_000;
    moving(5, 14);
    expect(codes()).toEqual(["prompt-rewrite", "prompt-rewrite"]);
  });

  it("reports messages that change whenever the user writes a new one", () => {
    const { step, codes } = setup();
    // A status note that only the newest user message carries.
    for (let i = 1; i <= 5; i++) step([...history(i), `m${i}+note`], { read: 1_000, turn: `u${i}` });
    expect(codes()).toEqual(["prompt-rewrite"]);
  });

  it("does not blame the plugin for cache misses on an unchanged prompt", () => {
    const { monitor, step, codes } = setup();
    for (let i = 1; i <= 3; i++) step(history(i));
    for (let i = 4; i <= 6; i++) step(history(i), { read: 0 });
    expect(codes()).toEqual(["cache-miss"]);
    expect(monitor.take([ID])[0].detail).toContain("sent the earlier messages unchanged");
  });

  it("ignores providers that never report cache reads and small prompts", () => {
    const silent = setup();
    for (let i = 1; i <= 8; i++) silent.step(history(i), { read: 0 });
    expect(silent.codes()).toEqual([]);
    const small = setup();
    for (let i = 1; i <= 8; i++) small.step(history(i), { total: 20_000, read: i === 1 ? 10_000 : 0 });
    expect(small.codes()).toEqual([]);
  });

  it("reports pruning that rewrites the prompt on most steps", () => {
    const { monitor, step, codes } = setup();
    step(history(1), { read: 1 });
    for (let i = 2; i <= 7; i++) {
      monitor.decisions(ID, `masks ${i}`);
      step([`masked ${i}`, ...history(i)], { read: 0 });
    }
    expect(codes()).toEqual(["frequent-pruning"]);
  });

  it("reports estimates that stay wrong and ratios that hide uncounted text", () => {
    const off = setup();
    const sample = { actual: 200_000, ratio: 1.4, samples: 9 };
    off.monitor.estimate(ID, { ...sample, expected: 100_000, samples: 2 });
    for (let i = 0; i < 6; i++) off.monitor.estimate(ID, { ...sample, expected: 190_000 });
    for (let i = 0; i < 3; i++) off.monitor.estimate(ID, { ...sample, expected: 100_000 });
    expect(off.codes()).toEqual([]);
    off.monitor.estimate(ID, { ...sample, expected: 100_000 });
    expect(off.codes()).toEqual(["estimate-off"]);

    const uncounted = setup();
    uncounted.monitor.estimate(ID, { ...sample, expected: 195_000, ratio: 6.2 });
    expect(uncounted.codes()).toEqual(["uncounted-text"]);
  });

  it("reports edits that never reach the request", () => {
    const { monitor, codes } = setup();
    for (let i = 0; i < 5; i++) monitor.delivered(ID, { counted: 100_000, sent: 103_000 });
    for (let i = 0; i < 2; i++) monitor.delivered(ID, { counted: 100_000, sent: 140_000 });
    expect(codes()).toEqual([]);
    monitor.delivered(ID, { counted: 100_000, sent: 140_000 });
    expect(codes()).toEqual(["lost-edit"]);
  });

  it("reports repeated cuts, slow requests, missing archives and failures", () => {
    const { clock, monitor, codes } = setup();
    monitor.cut(ID);
    monitor.cut(ID);
    clock.now += 31 * 60_000;
    monitor.cut(ID);
    expect(codes()).toEqual([]);
    monitor.cut(ID);
    monitor.cut(ID);

    const run = { elapsedMs: 7_000, messages: 9_000 };
    monitor.timing(ID, { ...run, slow: true });
    monitor.timing(ID, { ...run, slow: false });
    monitor.timing(ID, { ...run, slow: true });
    monitor.timing(ID, { ...run, slow: true });

    expect(monitor.archiveCheckDue(ID)).toBe(true);
    expect(monitor.archiveCheckDue(ID)).toBe(false);
    monitor.archives(ID, 20, 0);
    monitor.archives(ID, 20, 2);
    monitor.failure(ID, "unmanaged-request");
    expect(codes()).toEqual(["repeated-cuts", "slow", "missing-archive", "unmanaged-request"]);
  });

  it("hands findings only to the chats that ask for them", () => {
    const { monitor } = setup();
    monitor.failure("ses_child", "unsaved-state");
    expect(monitor.pendingSessions()).toEqual(["ses_child"]);
    expect(monitor.take(["ses_other"])).toEqual([]);
    const note = healthNote(monitor.take(["ses_child"]), "ses_parent");
    expect(note).toContain("subagent chat ses_child");
    expect(note).toContain("/ctx-health");
    expect(monitor.pendingSessions()).toEqual([]);
    expect(monitor.report("ses_parent")).toContain("Chat ses_child, noticed 1x");
  });
});

describe("validateMonitor", () => {
  it("defaults to on and rejects wrong types and unknown keys", () => {
    expect(validateMonitor(undefined)).toEqual({ enabled: true, notify: true });
    expect(validateMonitor({ notify: false })).toEqual({ enabled: true, notify: false });
    expect(() => validateMonitor({ enabled: "yes" })).toThrow("ctx.monitor.enabled must be boolean");
    expect(() => validateMonitor({ alerts: true })).toThrow();
  });
});
