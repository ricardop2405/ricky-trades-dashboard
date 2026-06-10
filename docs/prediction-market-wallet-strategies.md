# Prediction Market Wallet Strategies — Study

A study of how the most profitable wallets on **Polymarket** and **Manifold**
actually make money, based on published analyses of top-leaderboard wallets and
interviews with the traders themselves. Pairs with the extraction tool
`bot/production/src/wallet-strategy-extractor.ts` (`npm run strategies`), which
pulls live trade history for the current top wallets and classifies them into
the archetypes below.

> Context: roughly **80% of Polymarket participants lose money** over time.
> Profits concentrate in a small set of wallets running one of a handful of
> repeatable strategies. Average cross-market arbitrage windows have collapsed
> from ~12s (2024) to ~2.7s, with ~73% of arb profit captured by sub-100ms bots
> — so pure-speed arb is now a latency game, while the informational and
> structural edges below remain accessible.

---

## Polymarket archetypes

### 1. Whale conviction — the "Théo" playbook
The French trader Théo (wallets **Fredi9999, Theo4, PrincessCaro, Michie** — 11
accounts total) netted ~**$79–85M** on the 2024 US election. His edge was not
speed but a *researched disagreement with consensus*:

- Thesis: traditional polls undercount "shy" Trump voters (the **neighbor
  effect** — people report their neighbors' voting intentions more honestly
  than their own).
- He **commissioned private YouGov polling** to test the thesis before sizing up.
- Then deployed >$30M across correlated markets: the presidency, the popular
  vote, and the swing states (PA, MI, WI) — concentrated, mid-priced (20–60¢),
  directional, held to resolution.

**On-chain fingerprint:** few trades, very large average size, 40%+ of notional
in one event cluster, buys in the 25–75¢ band, no selling before resolution.

### 2. Diversified opinion grinding — the "Domer" playbook
Domer is the #1 all-time trader by both volume and profit (5,000+ markets,
~$300M volume). His self-described edge is **opinion arbitrage**: the delta
between what he believes and what the crowd prices, applied across thousands of
small, uncorrelated events rather than one big bet. Key habits:

- Trades constantly across politics, geopolitics, and miscellaneous events.
- Base-rate anchoring: in markets where "history rhymes," betting the
  historical base rate against crowd narratives is consistently +EV.
- Avoids the first 1–2 hours after major news (the overreaction window) unless
  he's the one with faster information.

**Fingerprint:** very high market count, low concentration (HHI < 0.05),
moderate sizes, both buys and sells, sustained activity over years.

### 3. Market making
The most consistent (if unglamorous) profile: quote both sides, earn the
spread. Published estimates put disciplined Polymarket MM at **78–85% win rate
and 1–3% monthly returns** with low volatility.

**Fingerprint:** thousands of trades, balanced buy/sell ratio, two-sided
activity in most markets, small per-trade size relative to total volume,
round-the-clock cadence.

### 4. News sniping
Polymarket prices take **3–15 minutes** to fully absorb breaking news; first
movers capture 20–50% of the move. Snipers monitor primary sources (wire
feeds, court dockets, sports injury reports), hit the stale side, and exit
within hours.

**Fingerprint:** bursty clusters of trades (many within 60s of each other),
short round-trips (median hold < 2h), high sell ratio shortly after buys.

### 5. Structural arbitrage
- **Sum-to-one:** buy YES + NO when combined asks < $1.00, merge via CTF for a
  riskless payout — exactly what `cow-polymarket-engine.ts` in this repo does.
- **Cross-venue:** same event priced differently on Polymarket vs Kalshi vs
  sportsbooks.
- **Correlated-market / liquidity arb:** related markets (e.g. candidate vs
  party) drifting out of line.

**Fingerprint:** buying *both outcomes of the same condition*, near-zero
directional exposure, bot-like 24h activity.

### 6. Tail strategies
- **Longshot farming:** accumulating <10¢ outcomes for asymmetric payoffs.
  Mostly -EV (longshot bias means cheap outcomes are usually *overpriced*),
  but a few wallets profit by selecting mispriced tails with real catalysts.
- **Favorite grinding:** buying >90¢ "near-certainties" for steady small
  yield — works until one blowup erases months of gains; sizing discipline is
  the entire edge.

## Manifold archetypes

Manifold (play-money, AMM-based, open API) is effectively a lab for bot
strategies. Top-profit users are disproportionately bots or heavy API users:

| Strategy | How it works |
|---|---|
| **Whale-fade / reversing large bets** | Scan the global bet feed for big bets that overshoot the AMM probability (often new users or trolls) and bet it back toward fair value. Repeatedly cited as the most lucrative bot strategy. |
| **Time-decay betting** | ~20% of markets are "Will X happen by DATE". Their probability should decay as the deadline nears; bots sell YES / buy NO on stale markets that haven't decayed. |
| **Velocity / momentum piggybacking** | The Velocity bot bets in the same direction as the last bettor, exploiting that informed humans under-bet their information. (Other bots in turn farm Velocity by baiting it.) |
| **Extreme-probability grinding** | "JuniorBot" style: supply liquidity at 97–99% where humans won't lock capital for tiny moves. |
| **Cross-market arbitrage** | Equivalent questions priced differently — bet both until they converge for a guaranteed profit (see BoltonBailey/manifold-arb, manifoldmarkets/market-maker on GitHub). |
| **Limit-order market making** | Resting limit orders around fair value; the official market-maker repo implements this. |

**Fingerprints the extractor uses:** `isApi` flag on bets (bot detection),
`limitProb` share (liquidity provision), bet-vs-`probBefore` direction
(momentum vs contrarian), and cadence/hour-coverage.

---

## What transfers to our bots

1. **Sum-to-one arb is validated but latency-compressed** — our CoW engine
   competes in a 2.7s-window game; FOK ordering already protects downside.
2. **The durable edges are informational** (Théo: better polling; Domer:
   base rates vs narrative), not mechanical. A "stale time-decay market"
   scanner is the most mechanizable of the informational edges and is cheap to
   test on Manifold first.
3. **Whale-fade works on Polymarket too**: the data-api `/trades` feed lets us
   detect outsized taker orders that move thin books, then fade the
   overreaction — same logic the Manifold bots proved.
4. **Copy-trading top wallets** is the most scalable retail strategy; the
   extractor's leaderboard + fingerprint output is the watchlist for it.

## Running the extractor

```bash
cd bot/production
npm run strategies                    # both platforms, top 20 wallets each
PLATFORM=polymarket TOP_N=50 npm run strategies
```

Requires outbound access to `data-api.polymarket.com` and
`api.manifold.markets` (run from the VPS — sandboxed environments with host
allowlists will get 403s). Reports land in `bot/production/reports/` as JSON +
Markdown.

## Sources

- [Entrepreneur — How the Trump whale "Théo" made $85M with the neighbor effect](https://www.entrepreneur.com/business-news/how-trump-whale-theo-made-48-million-neighbor-effect/482539)
- [The Block — French Polymarket whale's ~$79M election profit](https://www.theblock.co/post/324996/french-polymarket-whale-us-election-profit-france-ban)
- [Sherwood — The French whale's record payout](https://sherwood.news/markets/french-polymarket-theo-record-breaking-million-bet-pay-out/)
- [OnchainTimes — A chat with Domer, the #1 trader on Polymarket](https://www.onchaintimes.com/a-chat-with-domer-the-1-trader-on-polymarket/)
- [Datawallet — Top 10 Polymarket trading strategies](https://www.datawallet.com/crypto/top-polymarket-trading-strategies)
- [Polycopy — Polymarket trading strategies & top-trader leaderboard](https://polycopy.app/polymarket-trading-strategies)
- [Medium/ILLUMINATION — 4 Polymarket strategies bots actually profit from in 2026](https://medium.com/illumination/beyond-simple-arbitrage-4-polymarket-strategies-bots-actually-profit-from-in-2026-ddacc92c5b4f)
- [LaikaLabs — How to track Polymarket wallets](https://laikalabs.ai/prediction-markets/how-to-track-polymarket-wallets)
- [Manifold — What are good practices when creating a trading bot?](https://manifold.markets/ManaMaximizer/what-are-good-practices-when-creati)
- [Manifold — List of bots](https://manifold.markets/post/list-of-bots)
- [GitHub — manifoldmarkets/market-maker](https://github.com/manifoldmarkets/market-maker)
- [GitHub — BoltonBailey/manifold-arb](https://github.com/BoltonBailey/manifold-arb)
- [Polymarket data-API docs (endpoints used by the extractor)](https://docs.polymarket.com/api-reference/core/get-trader-leaderboard-rankings)
