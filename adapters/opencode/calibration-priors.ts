// PolyForm Noncommercial License 1.0.0 — see LICENSE
// Token-estimate ratios learned per model, shared by every session under one
// storage root. A session that meets a model for the first time starts from the
// ratio another session measured instead of an uncorrected estimate.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export interface CalibrationPrior {
  ratio: number;
  /** Uncalibrated request estimate the ratio was measured at. */
  baseTokens: number;
  updatedAt: number;
}

/** Below this size, unmeasured fixed overhead (tool schemas, framing) dominates the ratio. */
export const PRIOR_MIN_BASE_TOKENS = 100_000;
export const PRIOR_MIN_SAMPLES = 3;
const PRIOR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PRIOR_MAX_MODELS = 32;
const FILE_VERSION = 1;

export function calibrationPriorsFile(storageRoot: string): string {
  return join(storageRoot, "ctx-calibration.json");
}

function validPrior(value: unknown): value is CalibrationPrior {
  if (!value || typeof value !== "object") return false;
  const prior = value as Record<string, unknown>;
  return typeof prior.ratio === "number" && Number.isFinite(prior.ratio) && prior.ratio >= 0.1 && prior.ratio <= 10
    && typeof prior.baseTokens === "number" && Number.isFinite(prior.baseTokens) && prior.baseTokens > 0
    && typeof prior.updatedAt === "number" && Number.isFinite(prior.updatedAt);
}

/**
 * The ratio falls toward the tokenizer mismatch as a request grows, because the
 * unmeasured fixed overhead shrinks relative to it. Keeping the measurement taken
 * at the largest request therefore keeps the least inflated value, and a prior
 * applied to another large session errs low rather than high.
 */
export class CalibrationPriors {
  private priors: Map<string, CalibrationPrior> | undefined;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  get(modelKey: string): number | undefined {
    return this.load().get(modelKey)?.ratio;
  }

  /** Returns true when the stored prior changed. */
  record(modelKey: string, ratio: number, sampleCount: number, baseTokens: number): boolean {
    if (sampleCount < PRIOR_MIN_SAMPLES || baseTokens < PRIOR_MIN_BASE_TOKENS) return false;
    if (!Number.isFinite(ratio) || ratio < 0.1 || ratio > 10) return false;
    const priors = this.load();
    const stored = priors.get(modelKey);
    const now = this.now();
    if (stored && now - stored.updatedAt < PRIOR_MAX_AGE_MS) {
      // A clearly smaller request carries a more inflated ratio; keep the stored one.
      if (baseTokens < stored.baseTokens * 0.8) return false;
      // Nothing new to learn: avoid rewriting the file on every request of a growing session.
      if (Math.abs(stored.ratio - ratio) < 0.01 && baseTokens < stored.baseTokens * 1.1) return false;
    }
    priors.set(modelKey, { ratio, baseTokens, updatedAt: now });
    this.persist(priors);
    return true;
  }

  private load(): Map<string, CalibrationPrior> {
    if (!this.priors) this.priors = this.readFile();
    return this.priors;
  }

  private readFile(): Map<string, CalibrationPrior> {
    const result = new Map<string, CalibrationPrior>();
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as { version?: unknown; models?: unknown };
      if (parsed.version !== FILE_VERSION || !parsed.models || typeof parsed.models !== "object") return result;
      for (const [key, value] of Object.entries(parsed.models as Record<string, unknown>)) {
        if (validPrior(value)) result.set(key, { ratio: value.ratio, baseTokens: value.baseTokens, updatedAt: value.updatedAt });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.onError(error);
    }
    return result;
  }

  /** Advisory data: merge what other processes wrote, newest entry per model wins. */
  private persist(priors: Map<string, CalibrationPrior>): void {
    try {
      for (const [key, onDisk] of this.readFile()) {
        const mine = priors.get(key);
        if (!mine || onDisk.updatedAt > mine.updatedAt) priors.set(key, onDisk);
      }
      const kept = [...priors].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, PRIOR_MAX_MODELS);
      priors.clear();
      for (const [key, value] of kept) priors.set(key, value);
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: FILE_VERSION, models: Object.fromEntries(priors) }), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch (error) {
      this.onError(error);
    }
  }
}
