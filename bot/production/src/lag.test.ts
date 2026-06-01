import { describe, it, expect } from "vitest";
import {
  pearson,
  firstDifferences,
  correlationAtLag,
  estimateLag,
  rankByLag,
  RingBuffer,
  type PlatformLag,
} from "./lag";

// A reference random-walk price series we can shift to build laggy targets.
function randomWalk(n: number, seed = 1): number[] {
  let x = 100;
  let s = seed;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    // deterministic pseudo-random in [-1, 1]
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const step = (s / 0x7fffffff) * 2 - 1;
    x += step;
    out.push(x);
  }
  return out;
}

/** Build a target that reproduces `reference` shifted later by `lag` samples. */
function laggedCopy(reference: number[], lag: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < reference.length; i++) {
    const src = i - lag;
    out.push(src >= 0 ? reference[src] : reference[0]);
  }
  return out;
}

describe("pearson", () => {
  it("is 1 for identical series", () => {
    expect(pearson([1, 2, 3, 4], [1, 2, 3, 4])).toBeCloseTo(1, 6);
  });

  it("is -1 for perfectly inverted series", () => {
    expect(pearson([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 6);
  });

  it("is 0 for a flat series (no variance)", () => {
    expect(pearson([1, 2, 3], [5, 5, 5])).toBe(0);
  });

  it("returns 0 with insufficient data", () => {
    expect(pearson([1], [1])).toBe(0);
  });
});

describe("firstDifferences", () => {
  it("computes consecutive deltas", () => {
    expect(firstDifferences([1, 3, 6, 10])).toEqual([2, 3, 4]);
  });

  it("returns empty for short input", () => {
    expect(firstDifferences([5])).toEqual([]);
  });
});

describe("correlationAtLag", () => {
  it("aligns a perfectly lagged copy at its true lag", () => {
    const ref = randomWalk(60);
    const target = laggedCopy(ref, 4);
    const atTrue = correlationAtLag(firstDifferences(ref), firstDifferences(target), 4);
    const atWrong = correlationAtLag(firstDifferences(ref), firstDifferences(target), 0);
    expect(atTrue.correlation).toBeGreaterThan(atWrong.correlation);
    expect(atTrue.correlation).toBeCloseTo(1, 4);
  });
});

describe("estimateLag", () => {
  it("recovers a known positive lag (target trails reference)", () => {
    const ref = randomWalk(120);
    const target = laggedCopy(ref, 5); // 5 samples late
    const est = estimateLag(ref, target, { sampleIntervalMs: 1000, maxLagSeconds: 15 });
    expect(est.lagSamples).toBe(5);
    expect(est.lagSeconds).toBe(5);
    expect(est.confident).toBe(true);
    expect(est.correlation).toBeGreaterThan(0.9);
  });

  it("reports ~0 lag for a synchronized feed", () => {
    const ref = randomWalk(120);
    const target = ref.map((v) => v * 0.01 + 0.5); // scaled (implied prob) but in sync
    const est = estimateLag(ref, target, { sampleIntervalMs: 1000, maxLagSeconds: 15 });
    expect(est.lagSamples).toBe(0);
    expect(est.confident).toBe(true);
  });

  it("scales lag to seconds using the sample interval", () => {
    const ref = randomWalk(120);
    const target = laggedCopy(ref, 3);
    const est = estimateLag(ref, target, { sampleIntervalMs: 500, maxLagSeconds: 15 });
    expect(est.lagSamples).toBe(3);
    expect(est.lagSeconds).toBe(1.5); // 3 * 500ms
  });

  it("is not confident for an uncorrelated feed", () => {
    const ref = randomWalk(120, 1);
    const target = randomWalk(120, 999);
    const est = estimateLag(ref, target, {
      sampleIntervalMs: 1000,
      maxLagSeconds: 10,
      minCorrelation: 0.6,
    });
    expect(est.confident).toBe(false);
  });
});

describe("rankByLag", () => {
  it("orders confident, slowest feeds first", () => {
    const mk = (platform: string, lagSeconds: number, confident: boolean): PlatformLag => ({
      platform,
      estimate: {
        lagSamples: lagSeconds,
        lagSeconds,
        correlation: confident ? 0.8 : 0.1,
        confident,
        overlap: 50,
      },
    });

    const ranked = rankByLag([
      mk("fast", 1, true),
      mk("unknown", 9, false),
      mk("slow", 6, true),
      mk("medium", 3, true),
    ]);

    expect(ranked.map((p) => p.platform)).toEqual(["slow", "medium", "fast", "unknown"]);
  });
});

describe("RingBuffer", () => {
  it("retains the most recent samples once full", () => {
    const rb = new RingBuffer(3);
    rb.push(1);
    rb.push(2);
    rb.push(3);
    expect(rb.isFull()).toBe(true);
    expect(rb.toArray()).toEqual([1, 2, 3]);
    rb.push(4);
    expect(rb.toArray()).toEqual([2, 3, 4]);
    expect(rb.size).toBe(3);
  });
});
