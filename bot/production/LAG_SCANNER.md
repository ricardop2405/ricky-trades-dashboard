# Data-Source Lag Scanner

Scans many short-window crypto prediction markets side-by-side against the
**same** underlying spot price source and ranks **which platform lags its data
source the longest**.

## Why

The 15-minute up/down strategy makes its money on latency. The bot sees a spot
move on Binance/Coinbase/Pyth first; whichever venue re-prices its YES/NO odds
the slowest is the safest place to take a late-stage "sure thing" (the
70/30-into-lockdown trade). This scanner tells you where that edge is biggest.

## How it works

1. Every `LAG_SAMPLE_INTERVAL_MS`, poll the spot source **and** each platform's
   implied "up/yes" probability for the nearest BTC short-window market.
2. Each reading is **sample-and-held** into a rolling ring buffer — a stale feed
   that hasn't updated keeps its last value, which is exactly the lag we want to
   detect.
3. Once the window fills, each platform's first-differenced movements are
   cross-correlated against spot. The shift (in samples → seconds) with the
   strongest correlation is the platform's lag.
4. The ranked leaderboard is logged and upserted to Supabase
   (`market_lag_measurements`), where the dashboard renders it. Each emit also
   names a **🏆 winner** — the laggiest *confident* venue (lag > 0), i.e. the
   biggest edge — and appends the full ranking to `market_lag_history` so the
   dashboard can chart how lag (and the winner) shifts across the day.

It is a **read-only** measurement engine — it places no trades.

## Platforms

`triad`, `jupiter`, `dflow`, `kalshi`, `polymarket` (configurable via
`LAG_PLATFORMS`). Each adapter is best-effort and skips on error, so a fenced or
down API simply drops out of the ranking instead of crashing the scan. Some
APIs (Triad/Coinbase/Kalshi/Polymarket) are geo/Cloudflare fenced — set
`PROXY_URL` to route them through a proxy.

## Run

```bash
cd bot/production
npm install
npm run lag        # or: pm2 start ecosystem.config.js --only ricky-lag
```

## Env

| Var | Default | Meaning |
|-----|---------|---------|
| `LAG_ASSET` | `BTC` | Asset to measure |
| `LAG_SPOT_SOURCE` | `binance` | `binance` \| `coinbase` \| `pyth` |
| `LAG_SAMPLE_INTERVAL_MS` | `1000` | Polling grid spacing |
| `LAG_WINDOW_SAMPLES` | `120` | Samples per lag estimate (~2 min @ 1s) |
| `LAG_MAX_LAG_SECONDS` | `20` | Largest lag searched (both directions) |
| `LAG_MIN_CORRELATION` | `0.35` | Confidence threshold |
| `LAG_EMIT_INTERVAL_MS` | `15000` | How often to recompute + publish |
| `LAG_PLATFORMS` | `triad,jupiter,dflow,kalshi,polymarket` | Feeds to scan |
| `PROXY_URL` | — | Proxy for geo-fenced APIs |

## Interpreting the leaderboard

```
[LAG] 🏆 WINNER: POLYMARKET lags 6.0s (r=0.71) — biggest edge
[LAG] Leaderboard (longest data-source lag = biggest edge):
   1. ✓ polymarket   lag=  6.0s  r=0.71  stale=18%  fetch=240ms  n=120
   2. ✓ kalshi       lag=  4.0s  r=0.66  stale=22%  fetch=180ms  n=120
   3. ✓ dflow        lag=  2.0s  r=0.58  stale=12%  fetch= 90ms  n=120
   4. ✓ jupiter      lag=  1.0s  r=0.80  stale= 5%  fetch= 70ms  n=120
   5. · triad        lag=  0.0s  r=0.20  stale= 8%  fetch=110ms  n=120
```

- **lag** — seconds the platform trails spot. Higher = more reaction time = more edge.
- **r** — peak cross-correlation. A `✓` (CONF) means it cleared `LAG_MIN_CORRELATION`; `·` (LOW) means the lag estimate isn't trustworthy yet.
- **stale** — fraction of ticks with no fresh update (a slow/thin feed).
- **fetch** — average quote fetch latency (your own network path to that API).

The lag estimation math (`src/lag.ts`) is pure and unit-tested
(`src/lag.test.ts`).
