export interface ArchiveCompactionReport {
    archives: number;
    rewritten: number;
    /** Too recent, damaged, or changed meanwhile. Left exactly as they were. */
    skipped: number;
    bytesBefore: number;
    bytesAfter: number;
}
/**
 * Runs outside the main thread: verifying one archive can take seconds. Resolves to
 * undefined when there is nothing to do or another run is already at it.
 */
export declare function compactSourceArchives(storageRoot: string): Promise<ArchiveCompactionReport | undefined>;
export declare function runArchiveCompaction(storageRoot: string, now?: () => number): Promise<ArchiveCompactionReport | undefined>;
//# sourceMappingURL=archive-compaction.d.ts.map