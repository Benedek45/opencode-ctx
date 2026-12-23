// PolyForm Noncommercial License 1.0.0 — see LICENSE
// One-time compaction of source archives written before parents referenced
// their children's archives: each message stays in one archive per session.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { setPriority } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { COMPRESSION_SOURCE_KIND, parseSource, sourceDigest, sourceEnvelope } from "./compression-archive.js";
import { FilesystemContentStore } from "./content-store.js";
const JOB_TAG = "ctx-archive-compaction";
const MARKER_FILE = "source-archive-compaction-v1.json";
/** Younger archives may still be rolled back, so nothing may depend on them. */
const MIN_AGE_MS = 10 * 60_000;
const COLLECT_EVERY_BYTES = 32 * 1024 * 1024;
const running = new Map();
/**
 * Runs outside the main thread: verifying one archive can take seconds. Resolves to
 * undefined when there is nothing to do or another run is already at it.
 */
export function compactSourceArchives(storageRoot) {
    const active = running.get(storageRoot);
    // Only the caller that started the run gets the report, so it is logged once.
    if (active)
        return active.then(() => undefined);
    const job = needsCompaction(storageRoot).then(needed => needed ? inBackground(storageRoot) : undefined);
    running.set(storageRoot, job);
    job.catch(() => running.delete(storageRoot));
    return job;
}
async function needsCompaction(storageRoot) {
    if (await readMarker(storageRoot))
        return false;
    const archives = await new FilesystemContentStore(storageRoot).indexed({ kind: COMPRESSION_SOURCE_KIND });
    return archives.some(item => Date.now() - item.createdAt >= MIN_AGE_MS);
}
/**
 * Bun ignores worker heap limits and keeps the memory a worker used, gigabytes
 * here, so under Bun (the OpenCode CLI) this is a short-lived process instead.
 */
function inBackground(storageRoot) {
    return new Promise((resolve, reject) => {
        const settle = (outcome) => {
            if (outcome.error)
                reject(new Error(outcome.error));
            else
                resolve(outcome.report);
        };
        if (bunRunsScripts()) {
            const child = spawn(process.execPath, ["--smol", fileURLToPath(import.meta.url), JOB_TAG, storageRoot], {
                env: { ...process.env, BUN_BE_BUN: "1" }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
            });
            let output = "";
            child.stdout.setEncoding("utf8").on("data", (chunk) => { output = (output + chunk).slice(-4_096); });
            child.once("error", reject);
            child.once("close", code => {
                const line = output.split("\n").find(item => item.startsWith(JOB_TAG));
                if (line)
                    settle(JSON.parse(line.slice(JOB_TAG.length)));
                else
                    reject(new Error(`archive compaction process exited with code ${code}`));
            });
            try {
                if (child.pid)
                    setPriority(child.pid, 10);
            }
            catch { /* Priority is a courtesy. */ }
            child.unref();
            child.stdout.unref?.();
            return;
        }
        const worker = new Worker(new URL(import.meta.url), {
            workerData: { tag: JOB_TAG, storageRoot },
            // Without a limit the heap grew past 3 GB on 94 MB archives.
            resourceLimits: { maxOldGenerationSizeMb: 1_024 },
        });
        worker.unref();
        worker.once("message", settle);
        worker.once("error", reject);
        worker.once("exit", code => reject(new Error(`archive compaction worker exited with code ${code}`)));
    });
}
/** Compiled Bun programs act as plain Bun with BUN_BE_BUN=1 since 1.2.16. */
function bunRunsScripts() {
    const [major, minor] = (process.versions.bun ?? "0.0").split(".").map(Number);
    return major > 1 || (major === 1 && minor >= 3);
}
async function readMarker(storageRoot) {
    try {
        await readFile(join(storageRoot, MARKER_FILE));
        return true;
    }
    catch (err) {
        if (err.code === "ENOENT")
            return false;
        throw err;
    }
}
export async function runArchiveCompaction(storageRoot, now = Date.now) {
    const store = new FilesystemContentStore(storageRoot);
    let release;
    // Two compactions could each drop the copy the other one relies on.
    try {
        release = await store.lockMaintenance("source-archive-compaction", 1_000);
    }
    catch (err) {
        if (/timed out/.test(String(err)))
            return undefined;
        throw err;
    }
    try {
        if (await readMarker(storageRoot))
            return undefined;
        const report = { archives: 0, rewritten: 0, skipped: 0, bytesBefore: 0, bytesAfter: 0 };
        await store.adoptUnindexed();
        const sessions = new Map();
        for (const item of await store.indexed({ kind: COMPRESSION_SOURCE_KIND })) {
            const list = sessions.get(item.sessionId) ?? [];
            list.push(item);
            sessions.set(item.sessionId, list);
        }
        for (const archives of sessions.values()) {
            archives.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
            await compactSession(store, archives, now, report);
            await store.publishIndex();
        }
        const marker = join(storageRoot, MARKER_FILE);
        const tmp = `${marker}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify(report), { encoding: "utf8", mode: 0o600 });
        await rename(tmp, marker);
        return report;
    }
    finally {
        await release();
    }
}
/**
 * Oldest first. An archive only drops an entry when an archive handled before it
 * in this run still stores exactly that entry, and handled archives are not
 * touched again, so at every moment (and after a crash) one full copy exists.
 */
async function compactSession(store, archives, now, report) {
    const owners = new Map();
    let sinceCollection = 0;
    for (const { id, createdAt } of archives) {
        if (sinceCollection > COLLECT_EVERY_BYTES) {
            collectGarbage();
            sinceCollection = 0;
        }
        report.archives++;
        if (now() - createdAt < MIN_AGE_MS) {
            report.skipped++;
            continue;
        }
        try {
            const record = await store.get(id);
            const source = record && parseSource(record);
            if (!record || !source || Array.isArray(source)) {
                report.skipped++;
                continue;
            }
            if (source.version === 2) {
                // Already compact. Its own entries were verified when it was written.
                for (const entry of source.entries)
                    remember(owners, entryKey(entry), id);
                continue;
            }
            const { sessionId, blockId, messageIds, entries, digest } = source;
            if (new Set(messageIds).size !== entries.length
                || sourceDigest(sessionId, blockId, messageIds, entries) !== digest) {
                report.skipped++;
                continue;
            }
            const holders = new Map();
            const keys = entries.map(entryKey);
            entries.forEach((entry, index) => {
                const owner = owners.get(keys[index]);
                if (owner)
                    holders.set(entry.info.id, owner);
            });
            report.bytesBefore += record.byteSize;
            sinceCollection += record.byteSize;
            if (holders.size > 0) {
                const data = JSON.stringify(sourceEnvelope(sessionId, blockId, messageIds, entries, digest, holders));
                if (data.length < record.data.length) {
                    if (!await store.reencode(id, record.data, data)) {
                        report.skipped++;
                        continue;
                    }
                    report.rewritten++;
                    report.bytesAfter += Buffer.byteLength(data, "utf8");
                    entries.forEach((entry, index) => { if (!holders.has(entry.info.id))
                        remember(owners, keys[index], id); });
                    continue;
                }
            }
            report.bytesAfter += record.byteSize;
            for (const key of keys)
                remember(owners, key, id);
        }
        catch (err) {
            // Disk trouble must stop the run; one damaged archive must not.
            if (err.code)
                throw err;
            report.skipped++;
        }
    }
}
/** Bun otherwise lets garbage from 94 MB archives pile up. */
function collectGarbage() {
    globalThis.Bun?.gc?.(true);
}
/** Covers the message ID, so equal keys mean the same message with the same content. */
function entryKey(entry) {
    return createHash("sha256").update(JSON.stringify(entry), "utf8").digest("base64");
}
function remember(owners, key, id) {
    if (!owners.has(key))
        owners.set(key, id);
}
async function runJob(storageRoot) {
    try {
        return { report: await runArchiveCompaction(storageRoot) };
    }
    catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
    }
}
if (!isMainThread && workerData?.tag === JOB_TAG) {
    void runJob(workerData.storageRoot).then(outcome => parentPort.postMessage(outcome));
}
else if (isMainThread && process.argv[2] === JOB_TAG && process.argv[3]) {
    void runJob(process.argv[3]).then(outcome => { console.log(JOB_TAG + JSON.stringify(outcome)); });
}
//# sourceMappingURL=archive-compaction.js.map