// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Filesystem-backed ContentStore implementation for the opencode adapter.
// Atomic writes, recovery from corrupt index, path-traversal safe.
import { readFile, writeFile, rename, mkdir, rm, readdir, stat, chmod, open } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { InMemoryContentStore, deriveContentId, contentHash } from "../../services/contentStore.js";
/** Same-process instances targeting one directory must share one index view. */
const sharedStatesByStorageDir = new Map();
function sharedState(storageDir) {
    const key = normalize(storageDir);
    let state = sharedStatesByStorageDir.get(key);
    if (!state) {
        state = {
            indexCache: null,
            indexLoadPromise: null,
            indexWriteChain: Promise.resolve(),
            contentWriteChain: Promise.resolve(),
            historyChain: Promise.resolve(),
            historyWrites: new Map(),
            historyJobs: new Map(),
            historyBodies: new Map(),
            historyMetadata: new Map(),
            indexStamp: null,
            pendingUpserts: new Map(),
            pendingDeletions: new Set(),
        };
        sharedStatesByStorageDir.set(key, state);
    }
    return state;
}
// ── Path helpers ───────────────────────────────────────────────────────────
const BLOBS_DIR = "content-blobs";
const INDEX_FILE = "content-index.json";
const SNAPSHOTS_DIR = "session-snapshots";
const PENDING_SUFFIX = ".pending";
const PENDING_STALE_MS = 10 * 60_000;
const legacyKind = (kind) => kind === "history-message" || kind === "tool-output";
function storageLayout(storageDir) {
    const blobsDir = join(storageDir, BLOBS_DIR);
    const indexFile = join(storageDir, INDEX_FILE);
    const snapshotsDir = join(storageDir, SNAPSHOTS_DIR);
    return { blobsDir, indexFile, snapshotsDir };
}
function snapshotStamp(info) {
    return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
}
function validWorkspace(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 4096
        && !value.includes("\0") && isAbsolute(value) && resolve(value) === value;
}
function historySummary(snapshot) {
    let title;
    const supplied = snapshot.summary?.workspace;
    let workspace = supplied === undefined || validWorkspace(supplied) ? supplied : undefined;
    let assistantWorkspace;
    let ambiguousWorkspace = false;
    if (supplied !== undefined && !validWorkspace(supplied))
        ambiguousWorkspace = true;
    for (const entry of snapshot.rawEntries) {
        if (entry.info.role === "assistant") {
            const cwd = entry.info.path?.cwd;
            if (!validWorkspace(cwd) || (assistantWorkspace !== undefined && assistantWorkspace !== cwd)
                || (workspace !== undefined && workspace !== cwd))
                ambiguousWorkspace = true;
            else
                assistantWorkspace = cwd;
        }
        if (entry.info.role !== "user")
            continue;
        if (title !== undefined)
            continue;
        const text = entry.parts.find(part => part.type === "text");
        if (text?.text?.trim()) {
            // Detach V8 sliced-string backing storage from potentially huge user text.
            // UTF-16 preserves the existing code-unit truncation, including lone surrogates.
            title = Buffer.from(text.text.trim().replace(/\s+/g, " ").slice(0, 80), "utf16le").toString("utf16le");
        }
    }
    workspace ??= assistantWorkspace;
    const version = snapshot.stateVersion?.split(":");
    const revision = snapshot.summary?.revision ?? (version?.length === 5 && version.every(value => /^\d+$/.test(value))
        ? Number(version[1]) : undefined);
    const tokenCount = snapshot.summary?.tokenCount;
    return {
        sessionId: snapshot.sessionId,
        updatedAt: snapshot.updatedAt,
        title,
        revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : undefined,
        messageCount: snapshot.projectedEntries.length,
        tokenCount: typeof tokenCount === "number" && Number.isFinite(tokenCount) && tokenCount >= 0 ? tokenCount : undefined,
        ...(!ambiguousWorkspace && workspace ? { workspace } : {}),
    };
}
/** Reject IDs that try path traversal. */
function validateBlobId(id) {
    if (!id)
        throw new Error("content-store: empty blob id");
    if (id.includes("..") || id.includes("/") || id.includes("\\") || id.includes("\0")) {
        throw new Error(`content-store: invalid blob id (rejected path traversal): ${JSON.stringify(id)}`);
    }
    if (id.length > 256)
        throw new Error("content-store: blob id too long");
}
function blobPath(blobsDir, id) {
    validateBlobId(id);
    return join(blobsDir, `${id}.json`);
}
function pendingPath(blobsDir, id) {
    validateBlobId(id);
    return join(blobsDir, `${id}${PENDING_SUFFIX}`);
}
// ── Serialization helpers ──────────────────────────────────────────────────
function entryFromRecord(r) {
    return {
        id: r.id,
        sessionId: r.metadata.sessionId,
        projectId: r.metadata.projectId,
        source: r.metadata.source,
        kind: r.metadata.kind,
        blockId: r.metadata.blockId,
        callId: r.metadata.callId,
        label: r.metadata.label,
        createdAt: r.createdAt,
        byteSize: r.byteSize,
    };
}
function metadataFromEntry(e) {
    return {
        sessionId: e.sessionId,
        projectId: e.projectId,
        source: e.source,
        kind: e.kind,
        blockId: e.blockId,
        callId: e.callId,
        label: e.label,
    };
}
function recordToFilePayload(r) {
    return { ...r, metadata: { ...r.metadata } };
}
function filePayloadToRecord(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw new Error("content-store: malformed blob");
    const p = payload;
    if (typeof p.id !== "string" || typeof p.data !== "string" || !p.metadata
        || typeof p.metadata !== "object" || Array.isArray(p.metadata)
        || typeof p.metadata.sessionId !== "string"
        || typeof p.createdAt !== "number" || !Number.isFinite(p.createdAt)
        || typeof p.byteSize !== "number" || !Number.isFinite(p.byteSize) || p.byteSize < 0) {
        throw new Error("content-store: malformed blob");
    }
    return {
        id: p.id,
        data: p.data,
        metadata: p.metadata,
        createdAt: p.createdAt,
        byteSize: p.byteSize,
    };
}
// ── FilesystemContentStore ─────────────────────────────────────────────────
export class FilesystemContentStore {
    storageDir;
    blobsDir;
    indexFile;
    snapshotsDir;
    shared;
    constructor(storageDir) {
        this.storageDir = storageDir;
        const layout = storageLayout(storageDir);
        this.blobsDir = layout.blobsDir;
        this.indexFile = layout.indexFile;
        this.snapshotsDir = layout.snapshotsDir;
        this.shared = sharedState(storageDir);
    }
    // ── Initialization ──────────────────────────────────────────────────────
    /**
     * Ensure directory structure exists.
     * Call once before any read/write operations.
     */
    async ensureDir() {
        await Promise.all([
            mkdir(this.blobsDir, { recursive: true, mode: 0o700 }),
            mkdir(this.snapshotsDir, { recursive: true, mode: 0o700 }),
        ]);
    }
    // ── Index management ────────────────────────────────────────────────────
    async loadIndex() {
        if (this.shared.indexCache)
            return this.shared.indexCache;
        if (this.shared.indexLoadPromise)
            return this.shared.indexLoadPromise;
        this.shared.indexLoadPromise = (async () => {
            try {
                const { index: parsed, stamp, skippedPending } = await this.readDiskIndex();
                // Another process may be between publishing the index and clearing its
                // markers. This view lacks those records, so it must not count as synced:
                // the next save has to merge with the disk index instead of replacing it.
                this.shared.indexStamp = skippedPending ? null : stamp;
                this.shared.indexCache = parsed;
                return parsed;
            }
            catch {
                // Corrupt or missing index: rebuild from blob sidecars
                return this.rebuildIndex();
            }
        })();
        try {
            return await this.shared.indexLoadPromise;
        }
        finally {
            this.shared.indexLoadPromise = null;
        }
    }
    async isPending(id) {
        try {
            await stat(pendingPath(this.blobsDir, id));
            return true;
        }
        catch (err) {
            if (err.code === "ENOENT")
                return false;
            throw err;
        }
    }
    async writePendingMarker(path) {
        await writeFile(path, JSON.stringify({ pid: process.pid, at: Date.now() }), { encoding: "utf8", mode: 0o600 });
        await chmod(path, 0o600);
    }
    /**
     * Called only by writers about to (re)publish `id`. A marker left by a killed
     * writer would otherwise block that ID forever (and fail every batch that
     * contains it). A marker is stale when its recorded PID is dead or it is older
     * than PENDING_STALE_MS; legacy markers without a PID rely on age alone. Live
     * markers still reject. Reads keep treating any marker as unpublished.
     */
    async reclaimStalePending(id) {
        const path = pendingPath(this.blobsDir, id);
        let raw;
        let mtimeMs;
        try {
            mtimeMs = (await stat(path)).mtimeMs;
            raw = await readFile(path, "utf8");
        }
        catch (err) {
            if (err.code === "ENOENT")
                return;
            throw err;
        }
        let pid;
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed?.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0)
                pid = parsed.pid;
        }
        catch { /* legacy "1" marker */ }
        let stale = Date.now() - mtimeMs > PENDING_STALE_MS;
        if (!stale && pid !== undefined && pid !== process.pid) {
            try {
                process.kill(pid, 0);
            }
            catch (err) {
                stale = err.code === "ESRCH";
            }
        }
        if (!stale)
            throw new Error("content-store: blob publication is pending");
        await rm(path, { force: true });
    }
    async reclaimAbandonedPending(id) {
        const path = pendingPath(this.blobsDir, id);
        const info = await stat(path);
        if (Date.now() - info.mtimeMs <= PENDING_STALE_MS)
            return false;
        try {
            const owner = JSON.parse(await readFile(path, "utf8"));
            if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
                try {
                    process.kill(owner.pid, 0);
                    return false;
                }
                catch (err) {
                    if (err.code !== "ESRCH")
                        return false;
                }
            }
        }
        catch (err) {
            if (!(err instanceof SyntaxError))
                throw err;
        }
        const current = await stat(path);
        if (snapshotStamp(current) !== snapshotStamp(info))
            return false;
        await rm(path);
        return true;
    }
    async indexFileStamp() {
        try {
            return snapshotStamp(await stat(this.indexFile));
        }
        catch (err) {
            if (err.code === "ENOENT")
                return null;
            throw err;
        }
    }
    async readDiskIndex(includePending = false) {
        // Read and stamp the same inode even if another publisher renames the path.
        const file = await open(this.indexFile, "r");
        try {
            const index = JSON.parse(await file.readFile("utf8"));
            if (!index || typeof index !== "object" || index.version !== 1
                || !index.records || typeof index.records !== "object" || Array.isArray(index.records)) {
                throw new Error("content-store: malformed index");
            }
            const stamp = snapshotStamp(await file.stat());
            let skippedPending = false;
            for (const id of includePending ? [] : Object.keys(index.records)) {
                if (!await this.isPending(id))
                    continue;
                delete index.records[id];
                skippedPending = true;
            }
            return { index, stamp, skippedPending };
        }
        finally {
            await file.close();
        }
    }
    acquireIndexLock() {
        // Large legacy indexes can need many pending-marker stats during a merge.
        return this.acquireLock(`${this.indexFile}.lock`, 60_000);
    }
    async acquireLock(path, waitMs) {
        const deadline = Date.now() + waitMs;
        let attempt = 0;
        while (true) {
            let file;
            try {
                file = await open(path, "wx", 0o600);
            }
            catch (err) {
                if (err.code !== "EEXIST")
                    throw err;
            }
            if (file) {
                const identity = await file.stat();
                try {
                    await file.writeFile(JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
                }
                catch (err) {
                    await file.close();
                    await rm(path, { force: true });
                    throw err;
                }
                await file.close();
                return async () => {
                    try {
                        const current = await stat(path);
                        if (current.dev === identity.dev && current.ino === identity.ino)
                            await rm(path);
                    }
                    catch (err) {
                        if (err.code !== "ENOENT")
                            throw err;
                    }
                };
            }
            // Serialize stale-lock reclaimers, so two observers of a dead owner cannot
            // unlink a new owner's lock. A live PID is never evicted solely for age.
            let reaper;
            try {
                reaper = await open(`${path}.reap`, "wx", 0o600);
            }
            catch (err) {
                if (err.code !== "EEXIST")
                    throw err;
            }
            if (reaper) {
                try {
                    const info = await stat(path);
                    let dead = false;
                    try {
                        const owner = JSON.parse(await readFile(path, "utf8"));
                        if (Number.isSafeInteger(owner.pid) && owner.pid > 0) {
                            try {
                                process.kill(owner.pid, 0);
                            }
                            catch (err) {
                                dead = err.code === "ESRCH";
                            }
                        }
                        else
                            dead = Date.now() - info.mtimeMs > 30_000;
                    }
                    catch (err) {
                        if (err.code && err.code !== "ENOENT")
                            throw err;
                        dead = Date.now() - info.mtimeMs > 30_000;
                    }
                    if (dead) {
                        const current = await stat(path);
                        if (current.dev === info.dev && current.ino === info.ino
                            && current.mtimeMs === info.mtimeMs)
                            await rm(path, { force: true });
                    }
                }
                catch (err) {
                    if (err.code !== "ENOENT")
                        throw err;
                }
                finally {
                    await reaper.close();
                    await rm(`${path}.reap`, { force: true });
                }
            }
            if (Date.now() >= deadline)
                throw new Error("content-store: timed out waiting for index lock");
            await new Promise(resolve => setTimeout(resolve, Math.min(10 * 2 ** Math.min(attempt++, 4), 160)));
        }
    }
    async saveIndex(index, publishedIds = [], legacyDeletions) {
        const write = this.shared.indexWriteChain.then(async () => {
            const tmp = `${this.indexFile}.${randomUUID()}.tmp`;
            const release = await this.acquireIndexLock();
            try {
                const upserts = new Map(this.shared.pendingUpserts);
                const deletions = new Set(this.shared.pendingDeletions);
                let merged = index;
                if (legacyDeletions || await this.indexFileStamp() !== this.shared.indexStamp) {
                    try {
                        merged = (await this.readDiskIndex(!!legacyDeletions)).index;
                    }
                    catch (err) {
                        if (err.code === "ENOENT")
                            merged = { version: 1, records: {} };
                        else if (err instanceof SyntaxError || err.message === "content-store: malformed index") {
                            // Preserve the existing corrupt-index recovery contract, but do
                            // the exceptional full scan only while publication is locked.
                            merged = await this.rebuildIndex();
                            for (const [id, entry] of this.shared.pendingUpserts)
                                upserts.set(id, entry);
                        }
                        else
                            throw err;
                    }
                    for (const [id, entry] of upserts)
                        merged.records[id] = entry;
                    for (const id of deletions) {
                        if (!legacyDeletions?.has(id) || legacyKind(merged.records[id]?.kind))
                            delete merged.records[id];
                    }
                }
                // Serialize inside the chain so a concurrent mutation of the shared
                // in-memory index cannot be lost to out-of-order renames.
                await writeFile(tmp, JSON.stringify(merged), { encoding: "utf8", mode: 0o600 });
                await chmod(tmp, 0o600);
                await rename(tmp, this.indexFile);
                for (const id of publishedIds)
                    await rm(pendingPath(this.blobsDir, id), { force: true });
                this.shared.indexStamp = await this.indexFileStamp();
                for (const [id, entry] of upserts) {
                    if (this.shared.pendingUpserts.get(id) === entry)
                        this.shared.pendingUpserts.delete(id);
                }
                for (const id of deletions)
                    this.shared.pendingDeletions.delete(id);
                for (const [id, entry] of this.shared.pendingUpserts)
                    merged.records[id] = entry;
                for (const id of this.shared.pendingDeletions)
                    delete merged.records[id];
                // Keep all existing readers' shared index object current, too.
                index.records = merged.records;
                this.shared.indexCache = index;
            }
            catch (err) {
                try {
                    await rm(tmp, { force: true });
                }
                catch { /* best-effort */ }
                throw err;
            }
            finally {
                await release();
            }
        });
        this.shared.indexWriteChain = write.catch(() => undefined);
        await write;
    }
    async rebuildIndex() {
        // A rebuild is not a synchronized disk-index view. Publish its recovered
        // entries as local upserts on the next save.
        this.shared.indexStamp = null;
        const index = { version: 1, records: {} };
        try {
            const files = await readdir(this.blobsDir);
            for (const file of files) {
                if (!file.endsWith(".json"))
                    continue;
                const id = file.slice(0, -5);
                // Validate id before trusting it
                try {
                    validateBlobId(id);
                }
                catch {
                    continue;
                }
                try {
                    // A pending marker means a crash interrupted publication after the
                    // blob rename. Ignore it so rebuild cannot expose uncommitted data.
                    if (await this.isPending(id))
                        continue;
                    const raw = await readFile(join(this.blobsDir, file), "utf8");
                    const payload = JSON.parse(raw);
                    const record = filePayloadToRecord(payload);
                    if (record.id !== id)
                        continue;
                    index.records[id] = entryFromRecord(record);
                    this.shared.pendingUpserts.set(id, index.records[id]);
                }
                catch {
                    // Skip corrupt sidecars
                    continue;
                }
            }
        }
        catch {
            // blobsDir does not exist yet — empty index is fine
        }
        this.shared.indexCache = index;
        return index;
    }
    /** Force a full rescan from blob files. Useful after external changes. */
    async rescan() {
        this.shared.indexCache = null;
        await this.rebuildIndex();
    }
    // ── Core ContentStore operations ─────────────────────────────────────────
    async write(request) {
        return (await this.writeWithStatus(request)).record;
    }
    async writeWithStatus(request) {
        let result;
        const operation = this.shared.contentWriteChain.then(async () => {
            result = await this.writeWithStatusExclusive(request);
        });
        this.shared.contentWriteChain = operation.catch(() => undefined);
        await operation;
        return result;
    }
    async writeWithStatusExclusive(request) {
        await this.ensureDir();
        const id = request.id ?? deriveContentId(request.data, request.metadata);
        const index = await this.loadIndex();
        // Immutable: if already stored, return existing
        const existing = await this.getExclusive(id);
        if (existing)
            return { record: existing, created: false };
        if (await this.isPending(id)) {
            await this.reclaimStalePending(id);
            const recovered = await this.getExclusive(id);
            if (recovered)
                return { record: recovered, created: false };
        }
        const record = {
            id,
            data: request.data,
            metadata: { ...request.metadata },
            createdAt: Date.now(),
            byteSize: Buffer.byteLength(request.data, "utf8"),
        };
        // Atomic blob write
        const bp = blobPath(this.blobsDir, id);
        const pending = pendingPath(this.blobsDir, id);
        const tmp = `${bp}.${randomUUID()}.tmp`;
        try {
            await this.writePendingMarker(pending);
            await writeFile(tmp, JSON.stringify(recordToFilePayload(record)), { encoding: "utf8", mode: 0o600 });
            await chmod(tmp, 0o600);
            await rename(tmp, bp);
        }
        catch (err) {
            try {
                await rm(tmp, { force: true });
            }
            catch { /* best-effort */ }
            throw err;
        }
        try {
            // Update index only after the blob is durable. If index publication fails,
            // remove the blob and revert the shared index so a rescan cannot resurrect
            // an archive from a transaction that reported failure.
            index.records[id] = entryFromRecord(record);
            this.shared.pendingDeletions.delete(id);
            this.shared.pendingUpserts.set(id, index.records[id]);
            await this.saveIndex(index, [id]);
        }
        catch (err) {
            delete index.records[id];
            this.shared.pendingUpserts.delete(id);
            this.shared.pendingDeletions.add(id);
            this.shared.indexCache = index;
            await rm(bp, { force: true });
            await rm(pending, { force: true });
            throw err;
        }
        return { record, created: true };
    }
    /**
     * Batched immutable write. Each new blob is published exactly like
     * {@link writeWithStatus} (pending marker → atomic blob rename), but the
     * shared index — which spans every session and can be tens of MB — is
     * serialized ONCE for the batch instead of once per blob. Rewriting it per
     * blob made archiving a long re-fed history quadratic (minutes per turn).
     * Indexed records are skipped without reading their blobs; intact unindexed
     * blobs are adopted into the same publication without being overwritten. If the single
     * index publication fails, every blob created by this batch is removed and
     * the shared index reverted, matching the single-write rollback contract.
     */
    async writeMany(requests) {
        let results = [];
        const operation = this.shared.contentWriteChain.then(async () => {
            results = await this.writeManyExclusive(requests);
        });
        this.shared.contentWriteChain = operation.catch(() => undefined);
        await operation;
        return results;
    }
    async writeManyExclusive(requests) {
        if (requests.length === 0)
            return [];
        await this.ensureDir();
        const index = await this.loadIndex();
        const results = [];
        const created = [];
        const createdIds = new Set();
        const adoptedIds = new Set();
        const removeCreated = async () => {
            for (const item of created) {
                delete index.records[item.id];
                this.shared.pendingUpserts.delete(item.id);
                this.shared.pendingDeletions.add(item.id);
                try {
                    await rm(item.blob, { force: true });
                }
                catch { /* best-effort */ }
                try {
                    await rm(item.pending, { force: true });
                }
                catch { /* best-effort */ }
            }
            // Repairs do not own their existing blobs. Retry adoption on the next
            // lookup, but never leak a failed batch's dirty metadata into a later save.
            for (const id of adoptedIds) {
                delete index.records[id];
                this.shared.pendingUpserts.delete(id);
            }
            this.shared.indexCache = index;
        };
        try {
            for (const request of requests) {
                const id = request.id ?? deriveContentId(request.data, request.metadata);
                if (index.records[id] || createdIds.has(id)) {
                    results.push({ id, created: false });
                    continue;
                }
                // Defer repair publication so even a batch of orphaned blobs saves once.
                if (await this.getExclusive(id, false)) {
                    adoptedIds.add(id);
                    results.push({ id, created: false });
                    continue;
                }
                if (await this.isPending(id)) {
                    await this.reclaimStalePending(id);
                    if (await this.getExclusive(id, false)) {
                        adoptedIds.add(id);
                        results.push({ id, created: false });
                        continue;
                    }
                }
                const record = {
                    id,
                    data: request.data,
                    metadata: { ...request.metadata },
                    createdAt: Date.now(),
                    byteSize: Buffer.byteLength(request.data, "utf8"),
                };
                const bp = blobPath(this.blobsDir, id);
                const pending = pendingPath(this.blobsDir, id);
                const tmp = `${bp}.${randomUUID()}.tmp`;
                try {
                    await this.writePendingMarker(pending);
                    created.push({ id, blob: bp, pending });
                    createdIds.add(id);
                    await writeFile(tmp, JSON.stringify(recordToFilePayload(record)), { encoding: "utf8", mode: 0o600 });
                    await chmod(tmp, 0o600);
                    await rename(tmp, bp);
                }
                catch (err) {
                    try {
                        await rm(tmp, { force: true });
                    }
                    catch { /* best-effort */ }
                    throw err;
                }
                index.records[id] = entryFromRecord(record);
                this.shared.pendingDeletions.delete(id);
                this.shared.pendingUpserts.set(id, index.records[id]);
                results.push({ id, created: true });
            }
            if (created.length > 0 || adoptedIds.size > 0)
                await this.saveIndex(index, created.map(item => item.id));
        }
        catch (err) {
            await removeCreated();
            throw err;
        }
        return results;
    }
    async get(id) {
        const operation = this.shared.contentWriteChain.then(() => this.getExclusive(id));
        this.shared.contentWriteChain = operation.then(() => undefined, () => undefined);
        return operation;
    }
    /** Ids without a blob file. Stats only: no index, write queue or repair. */
    async missingBlobs(ids) {
        const missing = [];
        for (const id of ids) {
            try {
                await stat(blobPath(this.blobsDir, id));
            }
            catch (err) {
                if (err.code !== "ENOENT")
                    throw err;
                missing.push(id);
            }
        }
        return missing;
    }
    async ensureIndexed(ids) {
        const operation = this.shared.contentWriteChain.then(async () => {
            const index = await this.loadIndex();
            let repaired = 0;
            for (const id of new Set(ids)) {
                if (index.records[id])
                    continue;
                try {
                    if (await this.getExclusive(id, false))
                        repaired++;
                }
                catch { /* Damaged or unreadable blobs stay unindexed. */ }
            }
            // A failed publication keeps the validated entries dirty for the next save.
            if (repaired > 0)
                await this.saveIndex(index);
            return repaired;
        });
        this.shared.contentWriteChain = operation.then(() => undefined, () => undefined);
        return operation;
    }
    async getExclusive(id, publish = true) {
        validateBlobId(id);
        const index = await this.loadIndex();
        if (index.records[id])
            return this.readBlob(id);
        // Negative lookups only stat the blob: no scans, JSON reads, or publication.
        try {
            await stat(blobPath(this.blobsDir, id));
        }
        catch (err) {
            if (err.code === "ENOENT")
                return undefined;
            throw err;
        }
        if (await this.isPending(id))
            return undefined;
        const record = await this.readBlob(id);
        if (!record)
            return undefined;
        index.records[id] = entryFromRecord(record);
        this.shared.pendingDeletions.delete(id);
        this.shared.pendingUpserts.set(id, index.records[id]);
        if (!publish)
            return record;
        try {
            await this.saveIndex(index);
        }
        catch (err) {
            // Recovery never owns the existing blob. Leave it intact, but make the
            // next lookup retry adoption/publication rather than report a false repair.
            delete index.records[id];
            this.shared.pendingUpserts.delete(id);
            throw err;
        }
        return record;
    }
    async delete(id) {
        const operation = this.shared.contentWriteChain.then(() => this.deleteExclusive(id));
        this.shared.contentWriteChain = operation.then(() => undefined, () => undefined);
        return operation;
    }
    async deleteExclusive(id) {
        validateBlobId(id);
        const index = await this.loadIndex();
        if (!index.records[id]) {
            try {
                await stat(blobPath(this.blobsDir, id));
            }
            catch (err) {
                if (err.code === "ENOENT")
                    return false;
                throw err;
            }
            if (await this.isPending(id))
                return false;
        }
        // Delete the durable blob first. A failure must remain visible so callers do
        // not claim rollback succeeded while a rescan could resurrect the record.
        const bp = blobPath(this.blobsDir, id);
        await rm(bp, { force: true });
        await rm(pendingPath(this.blobsDir, id), { force: true });
        delete index.records[id];
        this.shared.pendingUpserts.delete(id);
        this.shared.pendingDeletions.add(id);
        try {
            await this.saveIndex(index);
        }
        catch (err) {
            // Blob deletion is authoritative. Keep the in-memory index free of this
            // record even if publishing the repaired index must wait for a retry.
            this.shared.indexCache = index;
            throw err;
        }
        return true;
    }
    async list(filter) {
        const index = await this.loadIndex();
        const entries = Object.values(index.records);
        const filtered = filter
            ? entries.filter(e => matchesFilter(e, filter))
            : entries;
        filtered.sort((a, b) => a.createdAt - b.createdAt);
        const results = [];
        for (const e of filtered) {
            const blob = await this.readBlob(e.id);
            if (blob)
                results.push(blob);
        }
        return results;
    }
    async search(query) {
        const index = await this.loadIndex();
        // Keep ranking query-local, and reject unrelated metadata before loading
        // payloads so a session-scoped search does not materialize the entire store.
        const searchEngine = new InMemoryContentStore();
        for (const entry of Object.values(index.records)) {
            if (query.filters && !matchesFilter(entry, query.filters))
                continue;
            const blob = await this.readBlob(entry.id);
            if (blob)
                await searchEngine.write({ data: blob.data, metadata: blob.metadata, id: blob.id });
        }
        return searchEngine.search(query);
    }
    async clear() {
        const operation = this.shared.contentWriteChain.then(() => this.clearExclusive());
        this.shared.contentWriteChain = operation.then(() => undefined, () => undefined);
        return operation;
    }
    async clearExclusive() {
        const index = await this.loadIndex();
        // Remove all blob files
        try {
            const files = await readdir(this.blobsDir);
            for (const file of files) {
                if (!file.endsWith(".json"))
                    continue;
                try {
                    await rm(join(this.blobsDir, file), { force: true });
                }
                catch { /* best-effort */ }
            }
        }
        catch { /* blobsDir may not exist */ }
        // Reset index
        for (const id of Object.keys(index.records)) {
            this.shared.pendingUpserts.delete(id);
            this.shared.pendingDeletions.add(id);
        }
        index.records = {};
        await this.saveIndex(index);
    }
    async size() {
        const index = await this.loadIndex();
        return Object.keys(index.records).length;
    }
    // ── Blob I/O ────────────────────────────────────────────────────────────
    async readBlob(id) {
        validateBlobId(id);
        const bp = blobPath(this.blobsDir, id);
        try {
            const raw = await readFile(bp, "utf8");
            const record = filePayloadToRecord(JSON.parse(raw));
            if (record.id !== id)
                throw new Error("content-store: blob id mismatch");
            return record;
        }
        catch (err) {
            if (err.code !== "ENOENT")
                throw err;
            // Blob missing: remove from index
            const index = await this.loadIndex();
            if (index.records[id]) {
                delete index.records[id];
                this.shared.pendingUpserts.delete(id);
                this.shared.pendingDeletions.add(id);
                await this.saveIndex(index);
            }
            return undefined;
        }
    }
    // ── In-place compaction ──────────────────────────────────────────────────
    /** Restore index entries for every intact blob that lost its own. */
    async adoptUnindexed() {
        const index = await this.loadIndex();
        const ids = (await readdir(this.blobsDir)).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5));
        return this.ensureIndexed(ids.filter(id => !index.records[id]));
    }
    /** Index metadata only: loads no blobs. */
    async indexed(filter) {
        const index = await this.loadIndex();
        return Object.values(index.records).filter(entry => matchesFilter(entry, filter))
            .map(({ id, sessionId, createdAt }) => ({ id, sessionId, createdAt }));
    }
    /**
     * Swap a blob for a smaller encoding of the same logical content, keeping its
     * ID. Only for encodings whose readers verify a digest of that content. Synced
     * before the rename: a power loss must leave the old or the new file, complete.
     * Returns false when the stored data is no longer `expected`.
     */
    async reencode(id, expected, data) {
        const operation = this.shared.contentWriteChain.then(async () => {
            const index = await this.loadIndex();
            const current = await this.readBlob(id);
            if (!current || current.data !== expected)
                return false;
            const record = { ...current, data, byteSize: Buffer.byteLength(data, "utf8") };
            const target = blobPath(this.blobsDir, id);
            const tmp = `${target}.${randomUUID()}.tmp`;
            try {
                const file = await open(tmp, "wx", 0o600);
                try {
                    await file.writeFile(JSON.stringify(recordToFilePayload(record)), "utf8");
                    await file.sync();
                }
                finally {
                    await file.close();
                }
                await rename(tmp, target);
            }
            catch (err) {
                await rm(tmp, { force: true }).catch(() => undefined);
                throw err;
            }
            // Sizes are advisory, so callers publish them once per batch.
            index.records[id] = entryFromRecord(record);
            this.shared.pendingUpserts.set(id, index.records[id]);
            return true;
        });
        this.shared.contentWriteChain = operation.then(() => undefined, () => undefined);
        return operation;
    }
    async publishIndex() {
        const operation = this.shared.contentWriteChain.then(async () => {
            if (this.shared.pendingUpserts.size > 0)
                await this.saveIndex(await this.loadIndex());
        });
        this.shared.contentWriteChain = operation.catch(() => undefined);
        await operation;
    }
    /** Advisory lock for one maintenance job on this storage root, across processes. */
    async lockMaintenance(name, waitMs) {
        await this.ensureDir();
        return this.acquireLock(join(this.storageDir, `${name}.lock`), waitMs);
    }
    /**
     * One migration per root. Blob-first deletion intentionally leaves the index
     * as the crash-recovery journal until the final publication. Each short batch
     * revalidates authoritative metadata under the normal cross-process lock.
     * No request awaits this promise.
     */
    purgeLegacyArchives() {
        if (this.shared.legacyPurge)
            return this.shared.legacyPurge;
        const operation = this.purgeLegacyArchivesExclusive();
        this.shared.legacyPurge = operation;
        void operation.then(() => { this.shared.legacyPurgeComplete = true; }, () => { this.shared.legacyPurge = undefined; });
        return operation;
    }
    /**
     * True once this root's one-time legacy purge has finished, in this process or
     * an earlier one. Until then the content index can still be very large, and
     * every archive write republishes it.
     */
    get legacyPurgeComplete() { return this.shared.legacyPurgeComplete === true; }
    async purgeLegacyArchivesExclusive() {
        await this.ensureDir();
        const marker = join(this.storageDir, "legacy-raw-archive-purge-v1.json");
        try {
            return JSON.parse(await readFile(marker, "utf8"));
        }
        catch (err) {
            if (err.code !== "ENOENT")
                throw err;
        }
        const report = { removed: {}, remaining: {}, unindexed: { records: 0, bytes: 0 }, pendingRemoved: 0, pendingRemaining: 0 };
        // Unlike normal reads, retain indexed pending IDs: their index metadata is
        // the only authority to classify them. Never infer kind from a filename.
        let disk = JSON.parse(await readFile(this.indexFile, "utf8").catch(err => {
            if (err.code === "ENOENT")
                return '{"version":1,"records":{}}';
            throw err;
        }));
        if (disk.version !== 1 || !disk.records || Array.isArray(disk.records))
            throw new Error("content-store: malformed purge index");
        let stamp = await this.indexFileStamp();
        const ids = Object.keys(disk.records).filter(id => legacyKind(disk.records[id].kind));
        const removed = new Set();
        for (let offset = 0; offset < ids.length; offset += 128) {
            const operation = this.shared.contentWriteChain.then(async () => {
                const release = await this.acquireIndexLock();
                try {
                    const current = await this.indexFileStamp();
                    if (current !== stamp) {
                        disk = JSON.parse(await readFile(this.indexFile, "utf8"));
                        if (disk.version !== 1 || !disk.records || Array.isArray(disk.records))
                            throw new Error("content-store: malformed purge index");
                        stamp = current;
                    }
                    for (const id of ids.slice(offset, offset + 128)) {
                        validateBlobId(id);
                        const entry = disk.records[id];
                        if (!entry || !legacyKind(entry.kind))
                            continue;
                        if (await this.isPending(id)) {
                            // Preserve any potentially live publication. A later startup retries.
                            if (!await this.reclaimAbandonedPending(id))
                                continue;
                            report.pendingRemoved++;
                        }
                        await rm(blobPath(this.blobsDir, id), { force: true });
                        removed.add(id);
                        const count = report.removed[entry.kind] ??= { records: 0, bytes: 0 };
                        count.records++;
                        count.bytes += entry.byteSize;
                    }
                }
                finally {
                    await release();
                }
            });
            this.shared.contentWriteChain = operation.catch(() => undefined);
            await operation;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        // Merge removals with foreign publications using the existing protocol.
        const publication = this.shared.contentWriteChain.then(async () => {
            const index = await this.loadIndex();
            for (const id of removed) {
                delete index.records[id];
                this.shared.pendingUpserts.delete(id);
                this.shared.pendingDeletions.add(id);
            }
            if (removed.size)
                await this.saveIndex(index, [], removed);
        });
        this.shared.contentWriteChain = publication.catch(() => undefined);
        await publication;
        const final = (await this.readDiskIndex(true).catch(err => {
            if (err.code === "ENOENT")
                return { index: { version: 1, records: {} } };
            throw err;
        })).index;
        // Past cross-process lost updates left some blobs out of the index. A blob's
        // own metadata classifies it: remove it only when that names an exact legacy
        // kind. Unindexed compression archives (still readable by id) and files
        // that do not parse as this blob are never touched.
        const files = await readdir(this.blobsDir);
        let visited = 0;
        for (const file of files) {
            if (!file.endsWith(".json"))
                continue;
            const id = file.slice(0, -".json".length);
            if (final.records[id])
                continue;
            try {
                const path = blobPath(this.blobsDir, id);
                const info = await stat(path);
                const parsed = JSON.parse(await readFile(path, "utf8"));
                if (parsed?.id === id && legacyKind(parsed.metadata?.kind)) {
                    let abandoned = true;
                    if (await this.isPending(id)) {
                        abandoned = await this.reclaimAbandonedPending(id);
                        if (abandoned)
                            report.pendingRemoved++;
                    }
                    if (abandoned) {
                        await rm(path, { force: true });
                        report.unindexed.records++;
                        report.unindexed.bytes += info.size;
                    }
                }
            }
            catch (err) {
                if (err.code !== "ENOENT" && !(err instanceof SyntaxError))
                    throw err;
            }
            if (++visited % 64 === 0)
                await new Promise(resolve => setTimeout(resolve, 1));
        }
        // Only reclaim an old orphan marker if its blob is absent. An unclassified
        // blob is never removed or accidentally made readable by this migration.
        for (const file of files) {
            if (!file.endsWith(PENDING_SUFFIX))
                continue;
            const id = file.slice(0, -PENDING_SUFFIX.length);
            try {
                validateBlobId(id);
                const info = await stat(pendingPath(this.blobsDir, id));
                let absent = false;
                try {
                    await stat(blobPath(this.blobsDir, id));
                }
                catch (err) {
                    if (err.code === "ENOENT")
                        absent = true;
                    else
                        throw err;
                }
                if (absent && !final.records[id] && Date.now() - info.mtimeMs > PENDING_STALE_MS) {
                    if (await this.reclaimAbandonedPending(id))
                        report.pendingRemoved++;
                    else
                        report.pendingRemaining++;
                }
                else
                    report.pendingRemaining++;
            }
            catch (err) {
                if (err.code !== "ENOENT")
                    throw err;
            }
            await new Promise(resolve => setTimeout(resolve, 1));
        }
        for (const entry of Object.values(final.records)) {
            const count = report.remaining[entry.kind ?? "(unknown)"] ??= { records: 0, bytes: 0 };
            count.records++;
            count.bytes += entry.byteSize;
        }
        if (Object.keys(report.remaining).some(legacyKind))
            throw new Error("content-store: legacy publications remain; retry cleanup on next startup");
        const tmp = `${marker}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify(report), { mode: 0o600 });
        await rename(tmp, marker);
        return report;
    }
    // ── Snapshot API (dashboard-friendly) ────────────────────────────────────
    /**
     * Return a serializable snapshot of all content records.
     * The dashboard uses this for the "raw" history view.
     */
    async historySnapshot() {
        const all = await this.list();
        return {
            version: 1,
            records: all,
            exportedAt: Date.now(),
        };
    }
    /** Atomically replace the latest raw/projected view for one session. */
    async saveSessionHistory(snapshot) {
        // Forced checkpoints supersede any capture waiting for this session's
        // coordinator. Never await that capture from inside the coordinator.
        const job = this.shared.historyJobs.get(snapshot.sessionId);
        if (job?.timer)
            clearTimeout(job.timer);
        this.shared.historyJobs.delete(snapshot.sessionId);
        await this.savePreparedSessionHistory(this.prepareSessionHistory(snapshot));
    }
    /** Must be called under the owning session coordinator; no borrowed arrays escape. */
    prepareSessionHistory(snapshot) {
        if (snapshot.summary?.workspace !== undefined && !validWorkspace(snapshot.summary.workspace)) {
            throw new Error("content-store: summary.workspace must be a normalized absolute directory (at most 4096 characters)");
        }
        const raw = JSON.stringify(snapshot.rawEntries);
        const projected = JSON.stringify(snapshot.projectedEntries);
        const { rawEntries: _raw, projectedEntries: _projected, ...header } = snapshot;
        return {
            sessionId: snapshot.sessionId,
            json: `${JSON.stringify(header).slice(0, -1)},"rawEntries":${raw},"projectedEntries":${projected}}`,
            digest: createHash("sha256").update(raw).update("\0").update(projected).digest("hex"),
            summary: historySummary(snapshot),
            stateVersion: snapshot.stateVersion,
        };
    }
    scheduleSessionHistory(sessionId, capture, report) {
        let job = this.shared.historyJobs.get(sessionId);
        if (!job) {
            job = { capture, report, requested: 0, completed: 0 };
            this.shared.historyJobs.set(sessionId, job);
        }
        job.capture = capture;
        job.report = report;
        job.requested++;
        // Fixed first-request deadline coalesces tool loops without starvation.
        if (!job.timer && !job.running) {
            job.timer = setTimeout(() => {
                job.timer = undefined;
                void this.flushSessionHistory(sessionId).catch(report);
            }, 250);
            job.timer.unref?.();
        }
    }
    async flushSessionHistory(sessionId) {
        const job = this.shared.historyJobs.get(sessionId);
        if (!job)
            return;
        if (job.timer) {
            clearTimeout(job.timer);
            job.timer = undefined;
        }
        if (job.running)
            return job.running;
        job.running = (async () => {
            while (job.completed !== job.requested && this.shared.historyJobs.get(sessionId) === job) {
                const generation = job.requested;
                const prepared = await job.capture();
                if (this.shared.historyJobs.get(sessionId) !== job)
                    return;
                // Capture always takes the latest coordinated state. A newer request
                // during I/O is captured again; only one immutable body is in flight.
                if (prepared)
                    await this.savePreparedSessionHistory(prepared);
                job.completed = generation;
            }
            if (this.shared.historyJobs.get(sessionId) === job)
                this.shared.historyJobs.delete(sessionId);
        })();
        try {
            await job.running;
        }
        catch (error) {
            // Keep the latest capture retryable by explicit flush or a later request.
            throw error;
        }
        finally {
            job.running = undefined;
        }
    }
    async savePreparedSessionHistory(prepared) {
        const id = prepared.sessionId;
        const previous = this.shared.historyWrites.get(id) ?? Promise.resolve();
        const operation = previous.then(() => this.saveSessionHistoryExclusive(prepared));
        const settled = operation.catch(() => undefined);
        this.shared.historyWrites.set(id, settled);
        try {
            await operation;
        }
        finally {
            if (this.shared.historyWrites.get(id) === settled)
                this.shared.historyWrites.delete(id);
        }
    }
    async saveSessionHistoryExclusive(prepared) {
        await this.ensureDir();
        const path = this.sessionSnapshotPath(prepared.sessionId);
        const previous = this.shared.historyBodies.get(path);
        const currentStamp = await stat(path).then(snapshotStamp).catch(err => {
            if (err.code === "ENOENT")
                return undefined;
            throw err;
        });
        if (previous?.digest === prepared.digest && previous.stamp === currentStamp) {
            const metadata = {
                version: 1, stamp: currentStamp, summary: prepared.summary,
                checkpoint: { stateVersion: prepared.stateVersion, updatedAt: prepared.summary.updatedAt },
            };
            await this.saveHistoryMetadata(path, metadata);
            this.shared.historyMetadata.set(path, metadata);
            return;
        }
        const tmp = `${path}.${randomUUID()}.tmp`;
        let summary;
        let written;
        try {
            // Capture metadata from the same input as serialization, before yielding.
            summary = prepared.summary;
            await writeFile(tmp, prepared.json, { encoding: "utf8", mode: 0o600 });
            await chmod(tmp, 0o600);
            try {
                written = await stat(tmp);
            }
            catch { /* metadata is optional */ }
            await rename(tmp, path);
        }
        catch (err) {
            try {
                await rm(tmp, { force: true });
            }
            catch { /* best effort */ }
            throw err;
        }
        // The exact history commit is authoritative. A disposable metadata failure
        // must never roll it back or make the caller report that history was lost.
        try {
            const published = await stat(path);
            // Another process may have replaced the snapshot after our rename. Never
            // attach our summary to that process's generation. Rename can change ctime.
            if (!summary || !written || published.dev !== written.dev || published.ino !== written.ino
                || published.size !== written.size || published.mtimeMs !== written.mtimeMs)
                return;
            const metadata = {
                version: 1,
                stamp: snapshotStamp(published),
                summary,
                checkpoint: { stateVersion: prepared.stateVersion, updatedAt: prepared.summary.updatedAt },
            };
            this.shared.historyBodies.set(path, { digest: prepared.digest, stamp: metadata.stamp });
            this.shared.historyMetadata.set(path, metadata);
            await this.saveHistoryMetadata(path, metadata);
        }
        catch { /* listing repairs missing/stale metadata */ }
    }
    async loadSessionHistory(sessionId, flush = true) {
        if (flush) {
            await this.flushSessionHistory(sessionId);
            await this.shared.historyWrites.get(sessionId);
        }
        for (const path of [this.sessionSnapshotPath(sessionId), this.legacySessionSnapshotPath(sessionId)]) {
            try {
                const raw = await readFile(path, "utf8");
                const parsed = JSON.parse(raw);
                if (parsed.version !== 1 || parsed.sessionId !== sessionId)
                    continue;
                if (!Array.isArray(parsed.rawEntries) || !Array.isArray(parsed.projectedEntries))
                    continue;
                try {
                    if ((await stat(`${path}.summary`)).size > 16_384)
                        throw new Error("oversized history metadata");
                    const metadata = JSON.parse(await readFile(`${path}.summary`, "utf8"));
                    if (metadata.version === 1 && metadata.stamp === snapshotStamp(await stat(path))
                        && metadata.summary?.sessionId === sessionId && metadata.checkpoint
                        && Number.isFinite(metadata.checkpoint.updatedAt)
                        && (metadata.checkpoint.stateVersion === undefined || typeof metadata.checkpoint.stateVersion === "string")) {
                        parsed.stateVersion = metadata.checkpoint.stateVersion;
                        parsed.updatedAt = metadata.checkpoint.updatedAt;
                        parsed.summary = { revision: metadata.summary.revision, tokenCount: metadata.summary.tokenCount,
                            ...(metadata.summary.workspace ? { workspace: metadata.summary.workspace } : {}) };
                    }
                }
                catch { /* legacy/missing metadata: exact snapshot remains usable */ }
                return parsed;
            }
            catch { /* try the next compatible path */ }
        }
        return undefined;
    }
    async listSessionHistories(resolveLegacyRevision) {
        // Coalesce concurrent dashboard instances and snapshot publication. Only
        // lightweight metadata survives this queue, never parsed history payloads.
        const operation = this.shared.historyChain.then(() => this.listSessionHistoriesExclusive(resolveLegacyRevision));
        this.shared.historyChain = operation.then(() => undefined, () => undefined);
        return operation;
    }
    async listSessionHistoriesExclusive(resolveLegacyRevision) {
        await this.ensureDir();
        const result = new Map();
        const files = await readdir(this.snapshotsDir);
        const present = new Set(files.map(file => join(this.snapshotsDir, file)));
        for (const path of this.shared.historyMetadata.keys()) {
            if (!present.has(path))
                this.shared.historyMetadata.delete(path);
        }
        for (const file of files) {
            if (!file.endsWith(".json"))
                continue;
            const path = join(this.snapshotsDir, file);
            try {
                const stamp = snapshotStamp(await stat(path));
                // A metadata-only checkpoint leaves the body inode unchanged. Always
                // read the small sidecar so another process's revision is observable.
                let metadata;
                {
                    try {
                        const sidecar = `${path}.summary`;
                        if ((await stat(sidecar)).size > 16_384)
                            throw new Error("oversized history metadata");
                        const parsed = JSON.parse(await readFile(sidecar, "utf8"));
                        const s = parsed.summary;
                        if (parsed.version === 1 && parsed.stamp === stamp && s
                            && typeof s.sessionId === "string" && this.isSessionSnapshotPath(path, s.sessionId)
                            && Number.isFinite(s.updatedAt) && Number.isSafeInteger(s.messageCount) && s.messageCount >= 0
                            && (s.title === undefined || (typeof s.title === "string" && s.title.length <= 80))
                            && (s.revision === undefined || (Number.isSafeInteger(s.revision) && s.revision >= 0))
                            && (s.tokenCount === undefined || (Number.isFinite(s.tokenCount) && s.tokenCount >= 0))
                            && (s.workspace === undefined || validWorkspace(s.workspace))) {
                            // Do not retain arbitrary fields from a sidecar in the shared cache.
                            metadata = { version: 1, stamp, summary: {
                                    sessionId: s.sessionId, updatedAt: s.updatedAt, title: s.title,
                                    revision: s.revision, messageCount: s.messageCount, tokenCount: s.tokenCount,
                                    ...(s.workspace ? { workspace: s.workspace } : {}),
                                } };
                            if (parsed.checkpoint && Number.isFinite(parsed.checkpoint.updatedAt)
                                && (parsed.checkpoint.stateVersion === undefined || typeof parsed.checkpoint.stateVersion === "string")) {
                                metadata.checkpoint = { updatedAt: parsed.checkpoint.updatedAt, stateVersion: parsed.checkpoint.stateVersion };
                            }
                        }
                    }
                    catch { /* legacy, corrupt, or stale sidecar: migrate below */ }
                    if (!metadata) {
                        // No usable sidecar. A result already derived from this exact
                        // snapshot generation (including "malformed") must not cost
                        // another full parse, e.g. when sidecar publication keeps failing.
                        const cached = this.shared.historyMetadata.get(path);
                        if (cached?.stamp === stamp)
                            metadata = cached;
                    }
                    if (!metadata) {
                        metadata = { version: 1, stamp };
                        try {
                            // Legacy migration is deliberately serial: at most one full JSON
                            // snapshot is parsed at a time, then only its summary is retained.
                            const parsed = JSON.parse(await readFile(path, "utf8"));
                            if (parsed.version === 1 && typeof parsed.sessionId === "string"
                                && this.isSessionSnapshotPath(path, parsed.sessionId) && Number.isFinite(parsed.updatedAt)
                                && Array.isArray(parsed.rawEntries) && Array.isArray(parsed.projectedEntries)) {
                                metadata.summary = historySummary(parsed);
                            }
                        }
                        catch { /* cache malformed files too, until their generation changes */ }
                        if (snapshotStamp(await stat(path)) !== stamp)
                            continue;
                        await this.saveHistoryMetadata(path, metadata);
                    }
                    this.shared.historyMetadata.set(path, metadata);
                }
                const summary = metadata.summary;
                if (!summary)
                    continue;
                if (summary.revision === undefined && resolveLegacyRevision) {
                    const revision = await resolveLegacyRevision(summary.sessionId);
                    if (Number.isSafeInteger(revision) && revision >= 0) {
                        summary.revision = revision;
                        await this.saveHistoryMetadata(path, metadata);
                    }
                }
                const canonical = path === this.sessionSnapshotPath(summary.sessionId);
                const previous = result.get(summary.sessionId);
                // Selection prefers the collision-resistant path too, even when an old
                // legacy file happens to carry a later timestamp.
                if (!previous || canonical)
                    result.set(summary.sessionId, { ...summary });
            }
            catch { /* skip malformed snapshots */ }
        }
        return [...result.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
    }
    isSessionSnapshotPath(path, sessionId) {
        return path === this.sessionSnapshotPath(sessionId) || path === this.legacySessionSnapshotPath(sessionId);
    }
    async saveHistoryMetadata(path, metadata) {
        const target = `${path}.summary`;
        const tmp = `${target}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, JSON.stringify(metadata), { encoding: "utf8", mode: 0o600 });
            await chmod(tmp, 0o600);
            await rename(tmp, target);
        }
        catch {
            try {
                await rm(tmp, { force: true });
            }
            catch { /* best effort */ }
        }
    }
    sessionSnapshotPath(sessionId) {
        const readable = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "session";
        return join(this.snapshotsDir, `${readable}-${contentHash(sessionId)}.json`);
    }
    legacySessionSnapshotPath(sessionId) {
        const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 128);
        return join(this.snapshotsDir, `${safe}.json`);
    }
    /**
     * Save a full snapshot to a JSON file.
     * Useful for dashboard export or debugging.
     */
    async saveSnapshot(filePath) {
        const snapshot = await this.historySnapshot();
        const tmp = `${filePath}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, JSON.stringify(snapshot, null, 2), { encoding: "utf8", mode: 0o600 });
            await chmod(tmp, 0o600);
            await rename(tmp, filePath);
        }
        catch (err) {
            try {
                await rm(tmp, { force: true });
            }
            catch { /* best-effort */ }
            throw err;
        }
    }
    /**
     * Load a snapshot from a JSON file and merge into the current store.
     * Existing records are NOT overwritten (immutability).
     * Returns the number of new records added.
     */
    async loadSnapshot(filePath) {
        const raw = await readFile(filePath, "utf8");
        const snapshot = JSON.parse(raw);
        if (snapshot.version !== 1)
            throw new Error("unknown snapshot version");
        let added = 0;
        for (const record of snapshot.records) {
            const existing = await this.get(record.id);
            if (!existing) {
                await this.write({ data: record.data, metadata: record.metadata, id: record.id });
                added++;
            }
        }
        return added;
    }
}
// ── Filter helper ──────────────────────────────────────────────────────────
function matchesFilter(entry, filter) {
    for (const [key, value] of Object.entries(filter)) {
        if (value === undefined)
            continue;
        const entryKey = key;
        if (entry[entryKey] !== value)
            return false;
    }
    return true;
}
//# sourceMappingURL=content-store.js.map