# Kalshi Copy-Trading Bot

Copies the best **currently-active** traders from Kalshi's public social
leaderboard into your own Kalshi account, with fixed-dollar sizing.

## Read this first — how copy-trading on Kalshi actually works

Kalshi is a centralized exchange, **not on-chain**, so there are no "wallets."
Two important facts shape this bot:

1. **The official Trade API is anonymous.** Your API keys let you read market
   data and trade *your own* account. The public trade feed (`GetTrades`) shows
   every fill's price/size/side but **never who** made it. So you cannot copy
   traders from the trading API alone.

2. **The data comes from Kalshi's *social* layer.** Kalshi has an opt-in
   leaderboard (`kalshi.com/social/leaderboard`) where top, ID-verified traders
   make their **open positions public**. This bot reads that, diffs it over
   time, and mirrors new entries into your account.

### Consequences you should accept before going live

- **It's poll-and-mirror, not instant.** We check positions every
  `KALSHI_POLL_INTERVAL_MS` (default 20s) and fill *after* they did — expect a
  slightly worse price than the trader you're copying.
- **Only opted-in traders are visible.** Traders who kept positions private are
  invisible, even if they're #1.
- **The social endpoints are undocumented** and can change. That part is built
  as a swappable adapter (see *Data source* below) so a change is a one-line
  config fix, not a rewrite.
- **This places real orders with real money in LIVE mode.** Start in SHADOW.

## Setup

```bash
cd bot/production
npm install
cp .env.example .env    # if you haven't already
```

Fill in the Kalshi section of `.env`:

```ini
# From kalshi.com → Settings → API
KALSHI_API_KEY_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
KALSHI_API_PRIVATE_KEY_PATH=/absolute/path/to/kalshi-key.pem
# (or paste the PEM inline as KALSHI_API_PRIVATE_KEY with \n escapes)
```

> Auth uses Kalshi's RSA request signing. When you create an API key on Kalshi
> you download a private key **once** — save it. Only your account (portfolio,
> orders) needs it; market data is public.

## Step 1 — Study the leaderboard (no orders, no keys needed)

```bash
npm run copy:study
```

This ranks the top `KALSHI_TOP_N` traders, flags who's **active** (traded in the
last `KALSHI_ACTIVE_WITHIN_HRS`), and profiles each one's strategy:

```
🟢 ACTIVE  # 1 @somewhale
         profit(weekly): $12,400 | open: 8 pos / 640 contracts
         style: Favorite-buyer (high-prob, low-variance)
         YES-bias: 75% | avg entry: 82¢ | top: Politics
         book: Politics×5, Economics/Indices×2, Sports×1
```

Use it to decide **who** actually has an edge and whose style you want.

## Step 2 — Shadow (paper) the ones you like

Point the bot at the active names from step 1:

```ini
KALSHI_LEADERBOARD_SOURCE=manual
KALSHI_FOLLOW_USERS=somewhale,another_trader,third
KALSHI_COPY_LIVE=false            # SHADOW — no real orders
```

```bash
npm run copy
```

In SHADOW mode it detects every new trade those traders make and logs exactly
what it *would* buy (contracts, price, cost) — but places **nothing**. Let it
run for a few days and confirm the edge is real before risking money.

> On first run it **primes a baseline** of their existing positions and does
> *not* copy them — it only acts on **new** trades from that point on.

## Step 3 — Go live

Once you're convinced:

```ini
KALSHI_COPY_LIVE=true
```

```bash
npm run copy
# or run it under pm2 with the others:
pm2 start ecosystem.config.js --only ricky-kalshi-copy
```

## Configuration reference

| Var | Default | Meaning |
|-----|---------|---------|
| `KALSHI_COPY_LIVE` | `false` | `true` places **real** orders. Keep false to paper-trade. |
| `KALSHI_FIXED_USD` | `25` | Fixed dollar size per copied entry. |
| `KALSHI_MAX_SLIPPAGE_CENTS` | `3` | How far above their/market price your limit will chase. |
| `KALSHI_DAILY_MAX_USD` | `200` | Hard cap on total spend per day. |
| `KALSHI_COPY_EXITS` | `true` | Also mirror it when a followed trader closes a position. |
| `KALSHI_TOP_N` | `10` | How many leaderboard names to consider. |
| `KALSHI_ACTIVE_WITHIN_HRS` | `48` | "Active" = traded within this window. |
| `KALSHI_POLL_INTERVAL_MS` | `20000` | How often to re-check followed traders. |
| `KALSHI_LEADERBOARD_SOURCE` | `native` | `native` \| `manual` \| `apify` (see below). |
| `KALSHI_FOLLOW_USERS` | — | Usernames to follow when source=`manual`. |

## Data source (the undocumented part)

`KALSHI_LEADERBOARD_SOURCE` picks where leaderboard + public positions come from:

- **`native`** — hits Kalshi's own social endpoints. Best-effort; if Kalshi
  moves them, open the Network tab on `kalshi.com/social/leaderboard`, copy the
  real request paths, and set `KALSHI_SOCIAL_BASE`, `KALSHI_LEADERBOARD_PATH`,
  `KALSHI_POSITIONS_PATH`. The adapter reads fields defensively (tries several
  key names) so small schema changes usually just work.
- **`manual`** — you supply `KALSHI_FOLLOW_USERS`. Most reliable; recommended
  once you've chosen who to copy. Still uses the native profile endpoint to read
  each trader's positions.
- **`apify`** — uses a maintained third-party scraper (needs `APIFY_TOKEN`).
  Slower but survives Kalshi UI changes.

## State & safety

- Position-diff state persists in `bot/production/state/kalshi-copy-state.json`
  (so restarts don't re-copy). Delete it to re-prime the baseline.
- Daily spend cap (`KALSHI_DAILY_MAX_USD`) and per-trade fixed size bound your
  risk. Orders are **limit** orders (never blind market buys) capped by
  `KALSHI_MAX_SLIPPAGE_CENTS`.
- Nothing here places an order unless `KALSHI_COPY_LIVE=true`.

## Legal / ToS note

Copying public positions is your call and your risk. Check Kalshi's Terms of
Service regarding automated access to the social/leaderboard endpoints and API
rate limits. This tool is provided as-is; you are responsible for how you use it.
