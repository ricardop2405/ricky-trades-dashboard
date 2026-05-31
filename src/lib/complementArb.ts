/**
 * Yes/No Complement Arbitrage — pure detection & display helpers.
 *
 * A binary market's YES and NO shares must redeem to exactly $1.00 combined at
 * resolution. Whenever the live book mispriices that identity there is a
 * risk-free spread to lock in until the market resolves:
 *
 *   • BUY BOTH  — when the YES ask + NO ask sum to LESS than $1.00, buy one of
 *                 each for < $1 and redeem the winning side for $1.
 *   • SELL BOTH — when the YES bid + NO bid sum to MORE than $1.00, sell (short)
 *                 one of each, collect > $1 now and pay out $1 at resolution.
 *
 * Both legs settle against the same market, so the position is delta-neutral
 * and the spread is captured regardless of the outcome.
 */

export type ComplementStrategy = "buy_both" | "sell_both";

export interface ComplementQuote {
  /** Best ask (price to BUY a YES share). */
  yesAsk: number;
  /** Best ask (price to BUY a NO share). */
  noAsk: number;
  /** Best bid (price to SELL a YES share). */
  yesBid: number;
  /** Best bid (price to SELL a NO share). */
  noBid: number;
}

export interface ComplementOpportunity {
  strategy: ComplementStrategy;
  sideA: string;
  sideB: string;
  priceA: number;
  priceB: number;
  /** Guaranteed profit per contract, before fees. Always positive. */
  spread: number;
}

/**
 * Detect same-market complement arbs for a single book. Returns every leg pair
 * whose guaranteed spread clears `minSpread` (default 1%). A book can surface
 * both directions at once (rare, but possible with a wide spread).
 */
export function detectComplementArb(
  quote: ComplementQuote,
  minSpread = 0.01,
): ComplementOpportunity[] {
  const opps: ComplementOpportunity[] = [];

  // BUY BOTH: asks sum to less than $1 → redeem the winner for $1.
  if (quote.yesAsk > 0 && quote.noAsk > 0) {
    const spread = 1 - (quote.yesAsk + quote.noAsk);
    if (spread > minSpread) {
      opps.push({
        strategy: "buy_both",
        sideA: "yes",
        sideB: "no",
        priceA: quote.yesAsk,
        priceB: quote.noAsk,
        spread,
      });
    }
  }

  // SELL BOTH: bids sum to more than $1 → collect now, pay $1 at resolution.
  if (quote.yesBid > 0 && quote.noBid > 0) {
    const spread = quote.yesBid + quote.noBid - 1;
    if (spread > minSpread) {
      opps.push({
        strategy: "sell_both",
        sideA: "sell_yes",
        sideB: "sell_no",
        priceA: quote.yesBid,
        priceB: quote.noBid,
        spread,
      });
    }
  }

  return opps;
}

/** True when a leg is a short (sell) leg of a sell-both complement arb. */
export function isSellLeg(side: string): boolean {
  return side.startsWith("sell_");
}

/** Human-readable label for a complement arb leg. */
export function formatComplementSide(side: string): string {
  switch (side) {
    case "yes":
      return "YES";
    case "no":
      return "NO";
    case "sell_yes":
      return "SELL YES";
    case "sell_no":
      return "SELL NO";
    default:
      return side.toUpperCase().replace(/_/g, " ");
  }
}
