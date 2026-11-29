import { afterEach, expect, it } from "bun:test";
import { mkdtemp, readFile, writeFile, rm, utimes, stat, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FilesystemContentStore } from "../adapters/opencode/content-store.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it("purges only exact indexed legacy kinds and resumes a blob-first crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "legacy-purge-")); roots.push(root);
  const store = new FilesystemContentStore(root);
  for (const kind of ["history-message", "tool-output", "compression-source-v1", "compression-summary-v1", "handoff-seed", "unknown"]) {
    await store.write({ id: kind, data: `payload-${kind}`, metadata: { sessionId: "s", kind } });
  }
  await rm(join(root, "content-blobs", "history-message.json"));
  await writeFile(join(root, "content-blobs", "tool-output.pending"), "1");
  await writeFile(join(root, "content-blobs", "orphan.pending"), "1");
  await writeFile(join(root, "content-blobs", "unclassified.pending"), "1");
  await writeFile(join(root, "content-blobs", "unclassified.json"), '{"never":"delete"}');
  const past = new Date(Date.now() - 700_000);
  for (const id of ["tool-output", "orphan", "unclassified"]) await utimes(join(root, "content-blobs", `${id}.pending`), past, past);
  const result = await store.purgeLegacyArchives();
  expect(result.removed["history-message"].records).toBe(1);
  expect(result.removed["tool-output"].records).toBe(1);
  expect(result.pendingRemoved).toBe(2);
  expect(result.pendingRemaining).toBe(1);
  for (const kind of ["compression-source-v1", "compression-summary-v1", "handoff-seed", "unknown"]) {
    expect((await store.get(kind))?.data).toBe(`payload-${kind}`);
  }
  expect(await stat(join(root, "content-blobs", "unclassified.json"))).toBeDefined();
  const raw = await readFile(join(root, "content-index.json"), "utf8");
  expect(raw.includes("\n")).toBe(false);
  expect(Object.keys(JSON.parse(raw).records)).toHaveLength(4);
  expect(await store.purgeLegacyArchives()).toEqual(result);
});

it("preserves a live publisher's marker even if old, and retries incomplete cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "legacy-purge-live-")); roots.push(root);
  const store = new FilesystemContentStore(root);
  await store.write({ id: "legacy", data: "keep until abandoned", metadata: { sessionId: "s", kind: "tool-output" } });
  const marker = join(root, "content-blobs", "legacy.pending");
  await writeFile(marker, JSON.stringify({ pid: process.pid }));
  const past = new Date(Date.now() - 700_000); await utimes(marker, past, past);
  await expect(store.purgeLegacyArchives()).rejects.toThrow("legacy publications remain");
  expect(await readFile(join(root, "content-blobs", "legacy.json"), "utf8")).toContain("keep until abandoned");
  await rm(marker);
  expect((await store.purgeLegacyArchives()).removed["tool-output"].records).toBe(1);
});

it("removes unindexed legacy blobs by their own metadata and keeps unindexed archives", async () => {
  const root = await mkdtemp(join(tmpdir(), "legacy-purge-orphans-")); roots.push(root);
  const donorRoot = await mkdtemp(join(tmpdir(), "legacy-purge-donor-")); roots.push(donorRoot);
  const donor = new FilesystemContentStore(donorRoot);
  const kinds = { "message-lost": "history-message", "tool-lost": "tool-output", "tool-stuck": "tool-output",
    "tool-live": "tool-output", "source-lost": "compression-source-v1", "summary-lost": "compression-summary-v1" };
  for (const [id, kind] of Object.entries(kinds)) await donor.write({ id, data: `payload-${id}`, metadata: { sessionId: "s", kind } });
  const store = new FilesystemContentStore(root);
  await store.write({ id: "indexed-source", data: "indexed", metadata: { sessionId: "s", kind: "compression-source-v1" } });
  // Blobs present on disk but absent from this root's index, as a lost index update leaves them.
  for (const id of Object.keys(kinds)) await copyFile(join(donorRoot, "content-blobs", `${id}.json`), join(root, "content-blobs", `${id}.json`));
  // A file that claims a legacy kind under another id is not this blob.
  await copyFile(join(donorRoot, "content-blobs", "tool-lost.json"), join(root, "content-blobs", "renamed.json"));
  const past = new Date(Date.now() - 700_000);
  await writeFile(join(root, "content-blobs", "tool-stuck.pending"), "1");
  await utimes(join(root, "content-blobs", "tool-stuck.pending"), past, past);
  await writeFile(join(root, "content-blobs", "tool-live.pending"), JSON.stringify({ pid: process.pid }));
  await utimes(join(root, "content-blobs", "tool-live.pending"), past, past);

  const result = await store.purgeLegacyArchives();
  expect(result.unindexed.records).toBe(3);
  expect(result.pendingRemoved).toBe(1);
  expect(result.pendingRemaining).toBe(1);
  const exists = (name: string) => stat(join(root, "content-blobs", name)).then(() => true, () => false);
  for (const gone of ["message-lost.json", "tool-lost.json", "tool-stuck.json", "tool-stuck.pending"]) expect(await exists(gone)).toBe(false);
  for (const kept of ["tool-live.json", "tool-live.pending", "renamed.json", "source-lost.json", "summary-lost.json"]) expect(await exists(kept)).toBe(true);
  // Unindexed archives stay recoverable by id.
  expect((await store.get("source-lost"))?.data).toBe("payload-source-lost");
  expect((await store.get("summary-lost"))?.data).toBe("payload-summary-lost");
  expect((await store.get("indexed-source"))?.data).toBe("indexed");
});
