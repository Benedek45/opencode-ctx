// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Token-estimate ratios learned per model, shared by every session under one
// storage root. A session that meets a model for the first time starts from the
// ratio another session measured instead of an uncorrected estimate.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
/** Below this size, unmeasured framing still distorts the ratio. */
export const PRIOR_MIN_BASE_TOKENS = 100_000;
export const PRIOR_MIN_SAMPLES = 3;
/** Ratios outside this range describe one unusual session, not the model's tokenizer. */
const PRIOR_MIN_RATIO = 0.25;
const PRIOR_MAX_RATIO = 4;
/** Smaller changes are not worth rewriting the file on every request. */
const PRIOR_MIN_CHANGE = 0.05;
const PRIOR_MAX_MODELS = 32;
/** Version 1 ratios also contained uncounted tool schemas and host notices. */
const FILE_VERSION = 2;
export function calibrationPriorsFile(storageRoot) {
    return join(storageRoot, "ctx-calibration.json");
}
function validPrior(value) {
    if (!value || typeof value !== "object")
        return false;
    const prior = value;
    return typeof prior.ratio === "number" && prior.ratio >= PRIOR_MIN_RATIO && prior.ratio <= PRIOR_MAX_RATIO
        && typeof prior.baseTokens === "number" && Number.isFinite(prior.baseTokens) && prior.baseTokens > 0
        && typeof prior.updatedAt === "number" && Number.isFinite(prior.updatedAt);
}
/**
 * Estimates count the whole request, so the ratio is the tokenizer mismatch and
 * does not depend on request size. The newest measurement wins, which also lets
 * a wrong value correct itself.
 */
export class CalibrationPriors {
    file;
    now;
    onError;
    priors;
    constructor(file, now = Date.now, onError = () => { }) {
        this.file = file;
        this.now = now;
        this.onError = onError;
    }
    get(modelKey) {
        return this.load().get(modelKey)?.ratio;
    }
    /** Returns true when the stored prior changed. */
    record(modelKey, ratio, sampleCount, baseTokens) {
        if (sampleCount < PRIOR_MIN_SAMPLES || baseTokens < PRIOR_MIN_BASE_TOKENS)
            return false;
        if (!(ratio >= PRIOR_MIN_RATIO && ratio <= PRIOR_MAX_RATIO))
            return false;
        const priors = this.load();
        const stored = priors.get(modelKey);
        if (stored && Math.abs(stored.ratio - ratio) < PRIOR_MIN_CHANGE)
            return false;
        priors.set(modelKey, { ratio, baseTokens, updatedAt: this.now() });
        this.persist(priors);
        return true;
    }
    load() {
        if (!this.priors)
            this.priors = this.readFile();
        return this.priors;
    }
    readFile() {
        const result = new Map();
        try {
            const parsed = JSON.parse(readFileSync(this.file, "utf8"));
            if (parsed.version !== FILE_VERSION || !parsed.models || typeof parsed.models !== "object")
                return result;
            for (const [key, value] of Object.entries(parsed.models)) {
                if (validPrior(value))
                    result.set(key, { ratio: value.ratio, baseTokens: value.baseTokens, updatedAt: value.updatedAt });
            }
        }
        catch (error) {
            if (error.code !== "ENOENT")
                this.onError(error);
        }
        return result;
    }
    /** Advisory data: merge what other processes wrote, newest entry per model wins. */
    persist(priors) {
        try {
            for (const [key, onDisk] of this.readFile()) {
                const mine = priors.get(key);
                if (!mine || onDisk.updatedAt > mine.updatedAt)
                    priors.set(key, onDisk);
            }
            const kept = [...priors].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, PRIOR_MAX_MODELS);
            priors.clear();
            for (const [key, value] of kept)
                priors.set(key, value);
            mkdirSync(dirname(this.file), { recursive: true });
            const tmp = `${this.file}.${randomUUID()}.tmp`;
            writeFileSync(tmp, JSON.stringify({ version: FILE_VERSION, models: Object.fromEntries(priors) }), { mode: 0o600 });
            chmodSync(tmp, 0o600);
            renameSync(tmp, this.file);
        }
        catch (error) {
            this.onError(error);
        }
    }
}
//# sourceMappingURL=calibration-priors.js.map