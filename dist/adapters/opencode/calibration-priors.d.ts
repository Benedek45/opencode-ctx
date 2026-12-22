export interface CalibrationPrior {
    ratio: number;
    /** Uncalibrated request estimate the ratio was measured at. */
    baseTokens: number;
    updatedAt: number;
}
/** Below this size, unmeasured framing still distorts the ratio. */
export declare const PRIOR_MIN_BASE_TOKENS = 100000;
export declare const PRIOR_MIN_SAMPLES = 3;
export declare function calibrationPriorsFile(storageRoot: string): string;
/**
 * Estimates count the whole request, so the ratio is the tokenizer mismatch and
 * does not depend on request size. The newest measurement wins, which also lets
 * a wrong value correct itself.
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