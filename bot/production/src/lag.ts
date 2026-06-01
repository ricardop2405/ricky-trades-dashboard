/**
 * RICKY TRADES — Price-Feed Lag Estimation (pure, dependency-free)
 *
 * The whole edge of the 15-min prediction-market strategy is LATENCY: the bot
 * reads the underlying spot source (Binance/Coinbase/Pyth) and registers a
 * price move *before* a prediction market re-prices its YES/NO odds. The
 * platform that lags its data source the longest is the safest place to take
 * a late-stage "sure thing".
 *
 * This module measures that lag. Given two time-series sampled on the same
 * fixed grid — a reference (spot price) and a target (a platform's implied
 * up-probability) — it finds the shift, in samples, that best aligns the
 * target's movements with the reference's. A positive lag means the target
 * trails the reference (it is slow); that lag, in seconds, is the edge.
 *
 * Everything here is pure numeric code so it can be unit-tested without any
 * network access.
 */

export interface LagEstimate {
  /** Lag in samples. Positive => target trails reference (target is slow). */
  lagSamples: number;
  /** Lag in seconds = lagSamples * sampleIntervalMs / 1000. */
  lagSeconds: number;
  /** Peak normalized cross-correlation at the chosen lag, in [-1, 1]. */
  correlation: number;
  /** True when correlation clears the confidence threshold. */
  confident: boolean;
  /** Number of overlapping sample pairs used at the chosen lag. */
  overlap: number;
}

export interface LagOptions {
  /** Spacing between samples, in milliseconds. */
  sampleIntervalMs: number;
  /** Largest lag to search for, in seconds (searched in both directions). */
  maxLagSeconds?: number;
  /** Minimum |correlation| for the estimate to be considered trustworthy. */
  minCorrelation?: number;
  /**
   * When true (default) the series are first-differenced before correlating,
   * so we align *movements* rather than levels. This is what makes a feed that
   * holds a stale value read as "lagging".
   */
  useDifferences?: boolean;
}

/** Pearson correlation of two equal-length arrays. Returns 0 when undefined. */
export function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;

  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;

  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }

  if (denA === 0 || denB === 0) return 0;
  return num / Math.sqrt(denA * denB);
}

/** Consecutive first differences: out[i] = series[i+1] - series[i]. */
export function firstDifferences(series: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < series.length; i++) out.push(series[i] - series[i - 1]);
  return out;
}

/**
 * Correlation between `reference` and `target` when `target` is shifted by
 * `lag` samples. Positive `lag` aligns reference[i] with target[i + lag] —
 * i.e. it asks "does the target reproduce the reference's value `lag` samples
 * later?". A high correlation there means the target trails by `lag`.
 */
export function correlationAtLag(reference: number[], target: number[], lag: number): { correlation: number; overlap: number } {
  const ref: number[] = [];
  const tar: number[] = [];
  for (let i = 0; i < reference.length; i++) {
    const j = i + lag;
    if (j >= 0 && j < target.length) {
      ref.push(reference[i]);
      tar.push(target[j]);
    }
  }
  return { correlation: pearson(ref, tar), overlap: ref.length };
}

/**
 * Estimate how far `target` lags `reference`. Both arrays must be sampled on
 * the same fixed time grid (use sample-and-hold so stale feeds keep their last
 * value). Searches lags in [-maxLag, +maxLag] and returns the one with the
 * strongest correlation.
 */
export function estimateLag(reference: number[], target: number[], options: LagOptions): LagEstimate {
  const { sampleIntervalMs } = options;
  const maxLagSeconds = options.maxLagSeconds ?? 30;
  const minCorrelation = options.minCorrelation ?? 0.3;
  const useDifferences = options.useDifferences ?? true;

  const ref = useDifferences ? firstDifferences(reference) : reference.slice();
  const tar = useDifferences ? firstDifferences(target) : target.slice();

  const maxLagSamples = Math.max(1, Math.round((maxLagSeconds * 1000) / sampleIntervalMs));
  // Need enough overlap to trust a correlation; require at least ~8 pairs.
  const minOverlap = 8;

  let best: LagEstimate = {
    lagSamples: 0,
    lagSeconds: 0,
    correlation: 0,
    confident: false,
    overlap: 0,
  };

  for (let lag = -maxLagSamples; lag <= maxLagSamples; lag++) {
    const { correlation, overlap } = correlationAtLag(ref, tar, lag);
    if (overlap < minOverlap) continue;
    // Prefer the strongest positive alignment; on ties favour the smaller |lag|.
    if (
      correlation > best.correlation ||
      (correlation === best.correlation && Math.abs(lag) < Math.abs(best.lagSamples))
    ) {
      best = {
        lagSamples: lag,
        lagSeconds: (lag * sampleIntervalMs) / 1000,
        correlation,
        confident: correlation >= minCorrelation,
        overlap,
      };
    }
  }

  return best;
}

export interface PlatformLag {
  platform: string;
  estimate: LagEstimate;
  /** Fraction of ticks where the feed failed to update / held a stale value. */
  staleRatio?: number;
  /** Average time to fetch a fresh quote, in ms. */
  avgFetchLatencyMs?: number;
  samples?: number;
}

/**
 * Rank platforms by how long they lag their data source — longest first.
 * Confident, positive-lag feeds (genuinely slow) sort to the top; feeds whose
 * lag we couldn't establish sink to the bottom.
 */
export function rankByLag(platforms: PlatformLag[]): PlatformLag[] {
  return platforms.slice().sort((a, b) => {
    if (a.estimate.confident !== b.estimate.confident) {
      return a.estimate.confident ? -1 : 1;
    }
    if (b.estimate.lagSeconds !== a.estimate.lagSeconds) {
      return b.estimate.lagSeconds - a.estimate.lagSeconds;
    }
    // Tie-break on correlation strength.
    return b.estimate.correlation - a.estimate.correlation;
  });
}

/**
 * A fixed-size ring buffer that keeps the most recent N samples on a time grid.
 * The scanner pushes one value per feed per tick (sample-and-hold), then reads
 * the whole window out for lag estimation.
 */
export class RingBuffer {
  private readonly data: number[];
  private start = 0;
  private count = 0;

  constructor(private readonly capacity: number) {
    this.data = new Array(capacity).fill(0);
  }

  push(value: number): void {
    const idx = (this.start + this.count) % this.capacity;
    if (this.count < this.capacity) {
      this.data[idx] = value;
      this.count++;
    } else {
      this.data[this.start] = value;
      this.start = (this.start + 1) % this.capacity;
    }
  }

  get size(): number {
    return this.count;
  }

  isFull(): boolean {
    return this.count === this.capacity;
  }

  toArray(): number[] {
    const out: number[] = new Array(this.count);
    for (let i = 0; i < this.count; i++) {
      out[i] = this.data[(this.start + i) % this.capacity];
    }
    return out;
  }
}
