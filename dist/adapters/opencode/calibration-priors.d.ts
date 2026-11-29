export interface CalibrationPrior {
    ratio: number;
    /** Uncalibrated request estimate the ratio was measured at. */
    baseTokens: number;
    updatedAt: number;
}
/** Below this size, unmeasured fixed overhead (tool schemas, framing) dominates the ratio. */
export declare const PRIOR_MIN_BASE_TOKENS = 100000;
export declare const PRIOR_MIN_SAMPLES = 3;
export declare function calibrationPriorsFile(storageRoot: string): string;
/**
 * The ratio falls toward the tokenizer mismatch as a request grows, because the
 * unmeasured fixed overhead shrinks relative to it. Keeping the measurement taken
 * at the largest request therefore keeps the least inflated value, and a prior
 * applied to another large session errs low rather than high.
 */
export declare class CalibrationPriors {
    private readonly file;
    private readonly now;
    private readonly onError;
    private priors;
    constructor(file: string, now?: () => number, onError?: (error: unknown) => void);
    get(modelKey: string): number | undefined;
    /** Returns true when the stored prior changed. */
    record(modelKey: string, ratio: number, sampleCount: number, baseTokens: number): boolean;
    private load;
    private readFile;
    /** Advisory data: merge what other processes wrote, newest entry per model wins. */
    private persist;
}
//# sourceMappingURL=calibration-priors.d.ts.map