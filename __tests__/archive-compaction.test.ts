// PolyForm Noncommercial License 1.0.0 — see LICENSE

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactSourceArchives, runArchiveCompaction } from "../adapters/opencode/archive-compaction.js";
import {
  archiveCompressionSource,
  COMPRESSION_SOURCE_KIND,
  loadCompressionSource,
  loadCompressionSourceWithHolders,
  parseSource,
} from "../adapters/opencode/compression-archive.js";
import { FilesystemContentStore } from "../adapters/opencode/content-store.js";
import type { HostMessageEntry } from "../adapters/opencode/host-types.js";

const S = "session-a";
const LATER = () => Date.now() + 60 * 60_000;

function entry(id: string, text = `${id} ${"x".repeat(2_000)}`): HostMessageEntry {
  return {
    info: { id, sessionID: S, role: "user", time: { created: 1 }, agent: "test", model: { providerID: "p", modelID: "m" } },
    parts: [{ id: `${id}-part`, sessionID: S, messageID: id, type: "text", text }],
  };
}

let root: string;
let store: FilesystemContentStore;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ctx-compaction-")); store = new FilesystemContentStore(root); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** Old layout: every archive repeats all of its messages. */
async function full(blockId: string, entries: HostMessageEntry[]) {
  const ids = entries.map(item => item.info.id);
  const { record } = await archiveCompressionSource(store, S, blockId, blockId, ids, entries);
  await new Promise(resolve => setTimeout(resolve, 2));
  return { id: record.id, blockId, ids, entries };
}
type Saved = Awaited<ReturnType<typeof full>>;
const load = (item: Saved) => loadCompressionSource(store, item.id, S, item.blockId, item.ids);
const stored = async (item: Saved) => {
  const source = parseSource((await store.get(item.id))!);
  return Array.isArray(source) ? [] : source.entries.map(value => value.info.id);
};

describe("source archives that reference other archives", () => {
  it("stores only new messages, points at the physical holder and loads everything", async () => {
    const child = await full("b1", [entry("m1"), entry("m2")]);
    const first = await loadCompressionSourceWithHolders(store, child.id, S, "b1", child.ids);
    const parentEntries = [...child.entries, entry("m3")];
    const parent = await archiveCompressionSource(store, S, "b2", "b2", ["m1", "m2", "m3"], parentEntries, first.holders);
    expect(parent.envelope.version).toBe(2);
    expect(parent.envelope.entries.map(item => item.info.id)).toEqual(["m3"]);

    const second = await loadCompressionSourceWithHolders(store, parent.record.id, S, "b2", ["m1", "m2", "m3"]);
    expect(second.entries).toEqual(parentEntries);
    expect([...second.holders].sort()).toEqual([["m1", child.id], ["m2", child.id], ["m3", parent.record.id]]);
  });

  it("rejects a holder with other content, a missing holder and a reference cycle", async () => {
    const child = await full("b1", [entry("m1", "original")]);
    const holders = new Map([["m1", child.id]]);
    const changed = await archiveCompressionSource(store, S, "b2", "b2", ["m1"], [entry("m1", "different")], holders);
    await expect(loadCompressionSource(store, changed.record.id, S, "b2", ["m1"])).rejects.toThrow("digest mismatch");

    const orphan = await archiveCompressionSource(store, S, "b3", "b3", ["m1"], child.entries, new Map([["m1", "source-gone"]]));
    await expect(loadCompressionSource(store, orphan.record.id, S, "b3", ["m1"])).rejects.toThrow("holder archive is missing");

    const { envelope } = await archiveCompressionSource(store, S, "b4", "b4", ["m1"], child.entries, holders);
    const loop = await store.write({ id: "loop", metadata: { sessionId: S, blockId: "b4", kind: COMPRESSION_SOURCE_KIND },
      data: JSON.stringify({ ...envelope, held: { loop: ["m1"] } }) });
    await expect(loadCompressionSource(store, loop.id, S, "b4", ["m1"])).rejects.toThrow("references itself");
  });
});

describe("archive compaction", () => {
  it("keeps one copy of each message, the same IDs and identical restored content", async () => {
    const one = await full("b1", [entry("m1"), entry("m2")]);
    const two = await full("b2", [entry("m3")]);
    const three = await full("b3", [entry("m1"), entry("m2"), entry("m3"), entry("m4")]);
    const edited = await full("b4", [entry("m1", "edited later"), entry("m4")]);
    const report = await runArchiveCompaction(root, LATER);
    expect(report).toMatchObject({ archives: 4, rewritten: 2, skipped: 0 });
    expect(report!.bytesAfter).toBeLessThan(report!.bytesBefore * 0.7);
    expect(await stored(three)).toEqual(["m4"]);
    expect(await stored(edited)).toEqual(["m1"]);
    for (const item of [one, two, three, edited]) expect(await load(item)).toEqual(item.entries);

    const file = join(root, "content-blobs", `${three.id}.json`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const index = JSON.parse(await readFile(join(root, "content-index.json"), "utf8"));
    expect(index.records[three.id].byteSize).toBe((await store.get(three.id))!.byteSize);
    expect(await runArchiveCompaction(root, LATER)).toBeUndefined();
  });

  it("includes archives that dropped out of the index", async () => {
    await full("b1", [entry("m1")]);
    const two = await full("b2", [entry("m1"), entry("m2")]);
    const indexFile = join(root, "content-index.json");
    const index = JSON.parse(await readFile(indexFile, "utf8"));
    delete index.records[two.id];
    await writeFile(indexFile, JSON.stringify(index));
    store = new FilesystemContentStore(`${root}/`);
    expect(await runArchiveCompaction(`${root}/`, LATER)).toMatchObject({ archives: 2, rewritten: 1 });
    expect(await load(two)).toEqual(two.entries);
  });

  it("neither changes nor relies on archives that could still be rolled back", async () => {
    const one = await full("b1", [entry("m1")]);
    const two = await full("b2", [entry("m1"), entry("m2")]);
    expect(await runArchiveCompaction(root)).toMatchObject({ archives: 2, rewritten: 0, skipped: 2 });
    expect(await stored(two)).toEqual(["m1", "m2"]);
    expect(await stored(one)).toEqual(["m1"]);
  });

  it("leaves a damaged archive alone and never uses it as the only copy", async () => {
    const bad = await full("b1", [entry("m1")]);
    const good = await full("b2", [entry("m1"), entry("m2")]);
    const file = join(root, "content-blobs", `${bad.id}.json`);
    const damaged = (await readFile(file, "utf8")).replace("m1 xx", "m1 xy");
    await writeFile(file, damaged);
    expect(await runArchiveCompaction(root, LATER)).toMatchObject({ rewritten: 0, skipped: 1 });
    expect(await readFile(file, "utf8")).toBe(damaged);
    expect(await load(good)).toEqual(good.entries);
  });

  it("survives an interruption and a parent written against a block compacted later", async () => {
    const one = await full("b1", [entry("m1"), entry("m2")]);
    const two = await full("b2", [entry("m2"), entry("m3")]);
    // Written while b2 still stored m2 itself.
    const { holders } = await loadCompressionSourceWithHolders(store, two.id, S, "b2", two.ids);
    const parentEntries = [...two.entries, entry("m4")];
    const parent = await archiveCompressionSource(store, S, "b3", "b3", ["m2", "m3", "m4"], parentEntries, holders);
    const four = await full("b4", [entry("m1"), entry("m2"), entry("m3"), entry("m4")]);

    const reencode = FilesystemContentStore.prototype.reencode;
    let calls = 0;
    FilesystemContentStore.prototype.reencode = async function (...args) {
      if (++calls === 2) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return reencode.apply(this, args);
    };
    try { await expect(runArchiveCompaction(root, LATER)).rejects.toThrow("disk full"); }
    finally { FilesystemContentStore.prototype.reencode = reencode; }
    for (const item of [one, two, four]) expect(await load(item)).toEqual(item.entries);

    expect(await runArchiveCompaction(root, LATER)).toMatchObject({ archives: 4, rewritten: 1, skipped: 0 });
    expect(await stored(two)).toEqual(["m3"]);
    expect(await stored(four)).toEqual([]);
    for (const item of [one, two, four]) expect(await load(item)).toEqual(item.entries);
    const chained = await loadCompressionSourceWithHolders(store, parent.record.id, S, "b3", ["m2", "m3", "m4"]);
    expect(chained.entries).toEqual(parentEntries);
    expect(chained.holders.get("m2")).toBe(one.id);
  });

  it("does not run twice at once", async () => {
    await full("b1", [entry("m1")]);
    const release = await store.lockMaintenance("source-archive-compaction", 100);
    try { expect(await runArchiveCompaction(root, LATER)).toBeUndefined(); }
    finally { await release(); }
    expect(await runArchiveCompaction(root, LATER)).toMatchObject({ archives: 1 });
  });

  it("compacts old archives outside the main thread and reports once", async () => {
    const one = await full("b1", [entry("m1")]);
    const two = await full("b2", [entry("m1"), entry("m2")]);
    const old = Date.now() - 60 * 60_000;
    const indexFile = join(root, "content-index.json");
    const index = JSON.parse(await readFile(indexFile, "utf8"));
    for (const item of [one, two]) index.records[item.id].createdAt = old + (item === two ? 1 : 0);
    await writeFile(indexFile, JSON.stringify(index));
    await store.rescan().catch(() => undefined);
    for (const item of [one, two]) {
      const file = join(root, "content-blobs", `${item.id}.json`);
      const blob = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...blob, createdAt: old + (item === two ? 1 : 0) }));
    }
    await store.rescan();
    const [report, second] = await Promise.all([compactSourceArchives(root), compactSourceArchives(root)]);
    expect(report).toMatchObject({ archives: 2, rewritten: 1 });
    expect(second).toBeUndefined();
    expect(await stored(two)).toEqual(["m2"]);
    expect(await load(two)).toEqual(two.entries);
  });
});
