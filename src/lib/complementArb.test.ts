import { describe, it, expect } from "vitest";
import {
  detectComplementArb,
  isSellLeg,
  formatComplementSide,
} from "./complementArb";

describe("detectComplementArb", () => {
  it("detects a buy-both arb when asks sum below $1", () => {
    const opps = detectComplementArb({
      yesAsk: 0.45,
      noAsk: 0.5,
      yesBid: 0.44,
      noBid: 0.49,
    });
    expect(opps).toHaveLength(1);
    expect(opps[0].strategy).toBe("buy_both");
    expect(opps[0].sideA).toBe("yes");
    expect(opps[0].sideB).toBe("no");
    expect(opps[0].spread).toBeCloseTo(0.05, 6);
  });

  it("detects a sell-both arb when bids sum above $1", () => {
    const opps = detectComplementArb({
      yesAsk: 0.56,
      noAsk: 0.55,
      yesBid: 0.54,
      noBid: 0.52,
    });
    expect(opps).toHaveLength(1);
    expect(opps[0].strategy).toBe("sell_both");
    expect(opps[0].sideA).toBe("sell_yes");
    expect(opps[0].sideB).toBe("sell_no");
    expect(opps[0].spread).toBeCloseTo(0.06, 6);
  });

  it("returns nothing for a fairly priced book inside the threshold", () => {
    const opps = detectComplementArb({
      yesAsk: 0.5,
      noAsk: 0.505,
      yesBid: 0.495,
      noBid: 0.5,
    });
    expect(opps).toHaveLength(0);
  });

  it("ignores spreads below the minimum threshold", () => {
    // 0.995 asks → 0.5% spread, under the default 1% minSpread → excluded.
    expect(detectComplementArb({ yesAsk: 0.495, noAsk: 0.5, yesBid: 0, noBid: 0 })).toHaveLength(0);
  });

  it("respects a custom minimum spread", () => {
    const quote = { yesAsk: 0.48, noAsk: 0.5, yesBid: 0, noBid: 0 };
    expect(detectComplementArb(quote, 0.05)).toHaveLength(0);
    expect(detectComplementArb(quote, 0.01)).toHaveLength(1);
  });

  it("can surface both directions on a single wide book", () => {
    const opps = detectComplementArb({
      yesAsk: 0.45,
      noAsk: 0.45,
      yesBid: 0.55,
      noBid: 0.55,
    });
    expect(opps.map((o) => o.strategy)).toEqual(["buy_both", "sell_both"]);
  });

  it("skips a side when one of its quotes is missing", () => {
    const opps = detectComplementArb({
      yesAsk: 0.4,
      noAsk: 0,
      yesBid: 0.6,
      noBid: 0.6,
    });
    expect(opps).toHaveLength(1);
    expect(opps[0].strategy).toBe("sell_both");
  });
});

describe("isSellLeg", () => {
  it("identifies short legs", () => {
    expect(isSellLeg("sell_yes")).toBe(true);
    expect(isSellLeg("sell_no")).toBe(true);
    expect(isSellLeg("yes")).toBe(false);
    expect(isSellLeg("no")).toBe(false);
  });
});

describe("formatComplementSide", () => {
  it("formats known legs", () => {
    expect(formatComplementSide("yes")).toBe("YES");
    expect(formatComplementSide("no")).toBe("NO");
    expect(formatComplementSide("sell_yes")).toBe("SELL YES");
    expect(formatComplementSide("sell_no")).toBe("SELL NO");
  });
});
