/**
 * RICKY TRADES — Prediction-Market Data-Source Lag Scanner
 *
 * Purpose: scan many short-window crypto prediction markets (Triad, Jupiter
 * Predict, DFlow, Kalshi, Polymarket, ...) side-by-side against the SAME
 * underlying spot price source, and measure which platform lags its data
 * source the longest.
 *
 * Why it matters: the 15-minute up/down strategy makes its money on latency.
 * The bot sees a spot move on Binance/Coinbase first; whichever platform
 * re-prices its YES/NO odds the slowest is the safest place to take a
 * late-stage "sure thing". This scanner ranks the platforms by that lag so we
 * point capital at the laggiest venue.
 *
 * How it works:
 *   1. Every SAMPLE_INTERVAL_MS, poll the spot source + each platform's implied
 *      "up" probability for the nearest BTC short-window market.
 *   2. Sample-and-hold each value into a rolling ring buffer (a stale feed that
 *      doesn't update keeps its old value — exactly the lag we want to catch).
 *   3. Once the window is full, cross-correlate each platform's movements
 *      against spot, estimate the lag in seconds, rank, log, and upsert the
 *      leaderboard into Supabase (`market_lag_measurements`).
 *
 * This is a read-only measurement engine — it places no trades.
 *
 * ENV:
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY     (required, via config)
 *   LAG_ASSET                  default "BTC"
 *   LAG_SPOT_SOURCE            "binance" | "coinbase" | "pyth"  (default binance)
 *   LAG_SAMPLE_INTERVAL_MS     default 1000
 *   LAG_WINDOW_SAMPLES         default 120   (window length used for one estimate)
 *   LAG_MAX_LAG_SECONDS        default 20
 *   LAG_MIN_CORRELATION        default 0.35
 *   LAG_EMIT_INTERVAL_MS       default 15000 (how often to recompute + publish)
 *   LAG_PLATFORMS              comma list, default "triad,jupiter,dflow,kalshi,polymarket"
 *   PROXY_URL / HTTPS_PROXY    optional, for geo/Cloudflare-fenced APIs
 */

import { createClient } from "@supabase/supabase-js";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { CONFIG } from "./config";
import { estimateLag, rankByLag, RingBuffer, type PlatformLag } from "./lag";
import { sleep } from "./utils";

const supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_KEY);

// ── Config ──────────────────────────────────────────────
const ASSET = (process.env.LAG_ASSET || "BTC").toUpperCase();
const SPOT_SOURCE = (process.env.LAG_SPOT_SOURCE || "binance").toLowerCase();
const SAMPLE_INTERVAL_MS = parseInt(process.env.LAG_SAMPLE_INTERVAL_MS || "1000");
const WINDOW_SAMPLES = parseInt(process.env.LAG_WINDOW_SAMPLES || "120");
const MAX_LAG_SECONDS = parseFloat(process.env.LAG_MAX_LAG_SECONDS || "20");
const MIN_CORRELATION = parseFloat(process.env.LAG_MIN_CORRELATION || "0.35");
const EMIT_INTERVAL_MS = parseInt(process.env.LAG_EMIT_INTERVAL_MS || "15000");
const ENABLED_PLATFORMS = (process.env.LAG_PLATFORMS || "triad,jupiter,dflow,kalshi,polymarket")
  .split(",")
  .map((p) => p.trim().toLowerCase())
  .filter(Boolean);

// ── Proxy (some platform APIs are geo / Cloudflare fenced) ──
const PROXY_URL =
  process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.ALL_PROXY || process.env.HTTP_PROXY || "";
let proxyAgent: any = null;
if (PROXY_URL && !PROXY_URL.includes("your-proxy") && !PROXY_URL.includes("placeholder")) {
  proxyAgent = PROXY_URL.startsWith("socks") ? new SocksProxyAgent(PROXY_URL) : new HttpsProxyAgent(PROXY_URL);
}

async function httpJson(url: string, init: RequestInit = {}, timeoutMs = 4000, useProxy = false): Promise<any | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    if (useProxy && proxyAgent) {
      const nodeFetch = (await import("node-fetch")).default;
      res = (await nodeFetch(url, { ...init, agent: proxyAgent, signal: controller.signal as any } as any)) as unknown as Response;
    } else {
      res = await fetch(url, { ...init, signal: controller.signal });
    }
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// ── Feed contract ───────────────────────────────────────
// Every feed returns a single number for the asset:
//   - spot feeds return the spot price (USD)
//   - platform feeds return the implied "up/yes" probability (0..1)
// Pearson is scale-invariant and we correlate first-differences, so mixing a
// price series with probability series is fine — we only care about the timing
// of co-movement, which is exactly the lag.
interface Feed {
  name: string;
  kind: "spot" | "platform";
  fetch: () => Promise<number | null>;
}

// ── Spot reference feeds ────────────────────────────────
const BINANCE_SYMBOL: Record<string, string> = { BTC: "BTCUSDT", ETH: "ETHUSDT", SOL: "SOLUSDT" };
const COINBASE_PAIR: Record<string, string> = { BTC: "BTC-USD", ETH: "ETH-USD", SOL: "SOL-USD" };
// Pyth Hermes price feed ids (mainnet)
const PYTH_FEED_ID: Record<string, string> = {
  BTC: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
};

async function fetchSpot(): Promise<number | null> {
  if (SPOT_SOURCE === "coinbase") {
    const pair = COINBASE_PAIR[ASSET];
    const d = await httpJson(`https://api.coinbase.com/v2/prices/${pair}/spot`, {}, 4000, true);
    const amt = Number(d?.data?.amount);
    return Number.isFinite(amt) && amt > 0 ? amt : null;
  }
  if (SPOT_SOURCE === "pyth") {
    const id = PYTH_FEED_ID[ASSET];
    const d = await httpJson(`https://hermes.pyth.network/v2/updates/price/latest?ids[]=${id}`, {}, 4000, true);
    const p = d?.parsed?.[0]?.price;
    if (!p) return null;
    const price = Number(p.price) * Math.pow(10, Number(p.expo));
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  // default: binance
  const sym = BINANCE_SYMBOL[ASSET];
  const d = await httpJson(`https://api.binance.com/api/v3/ticker/price?symbol=${sym}`, {}, 4000, true);
  const price = Number(d?.price);
  return Number.isFinite(price) && price > 0 ? price : null;
}

// ── Platform implied-probability feeds ──────────────────
// Each returns the nearest open short-window market's implied UP/YES prob.

const TRIAD_API = "https://beta.triadfi.co/api";
const TRIAD_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
  Accept: "application/json",
  Referer: "https://triadfi.co/",
  Origin: "https://triadfi.co",
};

function nearestOpen<T>(items: T[], endOf: (i: T) => number, nowSec: number): T | null {
  let best: T | null = null;
  let bestEnd = Infinity;
  for (const it of items) {
    const end = endOf(it);
    if (!Number.isFinite(end) || end <= nowSec) continue;
    if (end < bestEnd) {
      bestEnd = end;
      best = it;
    }
  }
  return best;
}

async function fetchTriadImplied(): Promise<number | null> {
  const coin = ASSET.toLowerCase();
  const d = await httpJson(`${TRIAD_API}/market/fast?lang=en-US&_ts=${Date.now()}`, { headers: TRIAD_HEADERS }, 4000, true);
  if (!Array.isArray(d)) return null;
  const now = Date.now() / 1000;
  const norm = (v: unknown) => {
    const n = Number(v ?? 0);
    return n > 1e12 ? n / 1000 : n;
  };
  for (const pool of d) {
    if ((pool.coin || "").toLowerCase() !== coin) continue;
    const open = (pool.markets || []).filter((m: any) => norm(m.marketEnd) > now && (m.isFast === true || m.type === "fast"));
    const m = nearestOpen(open, (x: any) => norm(x.marketEnd), now);
    const hype = Number(m?.hypePrice);
    if (Number.isFinite(hype) && hype > 0 && hype < 1) return hype;
  }
  return null;
}

const JUP_TIMED_API = "https://prediction-market-api.jup.ag/api/v1/events/crypto/timed";
async function fetchJupiterImplied(): Promise<number | null> {
  const coin = ASSET.toLowerCase();
  for (const interval of ["5m", "15m"]) {
    const d = await httpJson(`${JUP_TIMED_API}?subcategory=${coin}&tags=${interval}`, {}, 4000, true);
    const events = Array.isArray(d) ? d : d?.data || d?.events || [];
    const now = Date.now() / 1000;
    const candidates: { close: number; up: number }[] = [];
    for (const ev of events) {
      for (const m of ev.markets || []) {
        if (m.status !== "open") continue;
        const close = Number(m.closeTime || m.metadata?.closeTime || 0);
        if (close && close < now) continue;
        const title = (m.metadata?.title || m.title || "").toLowerCase();
        if (!title.includes("up")) continue;
        const up = Number(m.pricing?.buyYesPriceUsd || 0) / 1_000_000;
        if (up > 0 && up < 1) candidates.push({ close: close || Infinity, up });
      }
    }
    const nearest = nearestOpen(candidates, (c) => c.close, now);
    if (nearest) return nearest.up;
  }
  return null;
}

const DFLOW_API = "https://dev-prediction-markets-api.dflow.net";
async function fetchDflowImplied(): Promise<number | null> {
  // Discover short-window crypto events, then read the nearest market's yesAsk.
  const ev = await httpJson(`${DFLOW_API}/api/v1/events?limit=100`, {}, 4000, false);
  const events: any[] = ev?.events || [];
  const wanted = new Set(
    events
      .filter((e) => /15M|5M|MIN/i.test(e.seriesTicker || "") && (e.title || e.ticker || "").toUpperCase().includes(ASSET))
      .map((e) => e.ticker)
  );
  if (wanted.size === 0) return null;

  const mk = await httpJson(`${DFLOW_API}/api/v1/markets?limit=100&cursor=28000`, {}, 4000, false);
  const markets: any[] = (mk?.markets || mk?.data || []).filter((m: any) => wanted.has(m.eventTicker));
  const now = Date.now() / 1000;
  const open = markets.filter((m) => !m.expirationTime || Number(m.expirationTime) > now);
  const m = nearestOpen(open, (x: any) => Number(x.expirationTime || Infinity), now);
  const yesAsk = Number(m?.yesAsk ?? m?.yesBid);
  return Number.isFinite(yesAsk) && yesAsk > 0 && yesAsk < 1 ? yesAsk : null;
}

const KALSHI_API = "https://api.elections.kalshi.com/trade-api/v2";
async function fetchKalshiImplied(): Promise<number | null> {
  // Kalshi hourly BTC range markets. Pull open markets, take the nearest close,
  // and use yes mid (cents → prob). Best-effort across series naming.
  for (const series of [`KXBTC`, `KXBTCD`, `BTCD`]) {
    const d = await httpJson(`${KALSHI_API}/markets?series_ticker=${series}&status=open&limit=100`, {}, 4000, true);
    const markets: any[] = d?.markets || [];
    if (markets.length === 0) continue;
    const now = Date.now() / 1000;
    const open = markets
      .map((m) => ({ ...m, _close: Date.parse(m.close_time || "") / 1000 }))
      .filter((m) => Number.isFinite(m._close) && m._close > now);
    const m = nearestOpen(open, (x: any) => x._close, now);
    if (!m) continue;
    const bid = Number(m.yes_bid);
    const ask = Number(m.yes_ask);
    const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : Number(m.last_price);
    if (Number.isFinite(mid) && mid > 0) return mid / 100; // cents → probability
  }
  return null;
}

const POLY_GAMMA = "https://gamma-api.polymarket.com";
async function fetchPolymarketImplied(): Promise<number | null> {
  // Polymarket short-window "Bitcoin Up or Down" style markets.
  const d = await httpJson(
    `${POLY_GAMMA}/markets?closed=false&active=true&limit=100&order=endDate&ascending=true`,
    {},
    4000,
    true
  );
  const markets: any[] = Array.isArray(d) ? d : d?.data || [];
  const now = Date.now() / 1000;
  const matching = markets.filter((m) => {
    const q = (m.question || m.title || "").toLowerCase();
    return q.includes(ASSET.toLowerCase() === "btc" ? "bitcoin" : ASSET.toLowerCase()) && (q.includes("up") || q.includes("above") || q.includes("higher"));
  });
  const open = matching
    .map((m) => ({ ...m, _end: Date.parse(m.endDate || m.end_date || "") / 1000 }))
    .filter((m) => Number.isFinite(m._end) && m._end > now);
  const m = nearestOpen(open, (x: any) => x._end, now);
  if (!m) return null;
  // outcomePrices is a JSON-encoded array of strings, [yes, no]
  let prices: any = m.outcomePrices;
  if (typeof prices === "string") {
    try {
      prices = JSON.parse(prices);
    } catch {
      prices = null;
    }
  }
  const yes = Number(Array.isArray(prices) ? prices[0] : m.bestAsk ?? m.lastTradePrice);
  return Number.isFinite(yes) && yes > 0 && yes < 1 ? yes : null;
}

const PLATFORM_FEEDS: Record<string, () => Promise<number | null>> = {
  triad: fetchTriadImplied,
  jupiter: fetchJupiterImplied,
  dflow: fetchDflowImplied,
  kalshi: fetchKalshiImplied,
  polymarket: fetchPolymarketImplied,
};

// ── Per-feed rolling state ──────────────────────────────
interface FeedState {
  name: string;
  kind: "spot" | "platform";
  fetchFn: () => Promise<number | null>;
  buffer: RingBuffer;
  lastValue: number | null;
  ticks: number;
  staleTicks: number; // ticks where the fetch failed or value didn't change
  latencySum: number;
  latencyCount: number;
}

function buildFeeds(): FeedState[] {
  const feeds: FeedState[] = [
    { name: `spot:${SPOT_SOURCE}`, kind: "spot", fetchFn: fetchSpot } as any,
  ];
  for (const p of ENABLED_PLATFORMS) {
    const fn = PLATFORM_FEEDS[p];
    if (fn) feeds.push({ name: p, kind: "platform", fetchFn: fn } as any);
    else console.warn(`[LAG] Unknown platform "${p}" — skipping`);
  }
  return feeds.map((f) => ({
    ...f,
    buffer: new RingBuffer(WINDOW_SAMPLES),
    lastValue: null,
    ticks: 0,
    staleTicks: 0,
    latencySum: 0,
    latencyCount: 0,
  }));
}

async function sampleFeed(feed: FeedState): Promise<void> {
  const t0 = Date.now();
  const value = await feed.fetchFn();
  const latency = Date.now() - t0;

  if (value !== null) {
    feed.latencySum += latency;
    feed.latencyCount++;
    if (feed.lastValue !== null && value === feed.lastValue) feed.staleTicks++;
    feed.lastValue = value;
  } else {
    feed.staleTicks++; // failed fetch — treat as stale
  }

  // Sample-and-hold: a feed with no fresh value keeps its last reading.
  if (feed.lastValue !== null) {
    feed.buffer.push(feed.lastValue);
    feed.ticks++;
  }
}

async function emitMeasurements(feeds: FeedState[]): Promise<void> {
  const spot = feeds.find((f) => f.kind === "spot");
  if (!spot || !spot.buffer.isFull()) {
    console.log(`[LAG] Spot buffer not ready (${spot?.buffer.size ?? 0}/${WINDOW_SAMPLES}) — skipping emit`);
    return;
  }
  const spotSeries = spot.buffer.toArray();

  const results: PlatformLag[] = [];
  for (const feed of feeds) {
    if (feed.kind !== "platform") continue;
    if (feed.buffer.size < Math.min(WINDOW_SAMPLES, 16)) {
      results.push({
        platform: feed.name,
        estimate: { lagSamples: 0, lagSeconds: 0, correlation: 0, confident: false, overlap: 0 },
        samples: feed.buffer.size,
        staleRatio: feed.ticks ? feed.staleTicks / feed.ticks : 1,
        avgFetchLatencyMs: feed.latencyCount ? feed.latencySum / feed.latencyCount : undefined,
      });
      continue;
    }
    // Align lengths: estimateLag handles overlap, but keep equal length window.
    const platformSeries = feed.buffer.toArray();
    const len = Math.min(spotSeries.length, platformSeries.length);
    const estimate = estimateLag(
      spotSeries.slice(spotSeries.length - len),
      platformSeries.slice(platformSeries.length - len),
      { sampleIntervalMs: SAMPLE_INTERVAL_MS, maxLagSeconds: MAX_LAG_SECONDS, minCorrelation: MIN_CORRELATION }
    );
    results.push({
      platform: feed.name,
      estimate,
      samples: feed.buffer.size,
      staleRatio: feed.ticks ? feed.staleTicks / feed.ticks : 1,
      avgFetchLatencyMs: feed.latencyCount ? feed.latencySum / feed.latencyCount : undefined,
    });
  }

  const ranked = rankByLag(results);

  // The winner is the laggiest CONFIDENT, genuinely-slow (lag > 0) venue —
  // that's the safest place to take the late-stage "sure thing".
  const winner = ranked.find((r) => r.estimate.confident && r.estimate.lagSeconds > 0) ?? null;

  console.log("─────────────────────────────────────────────────────");
  console.log(`[LAG] ${ASSET} vs ${spot.name} | window=${WINDOW_SAMPLES} @ ${SAMPLE_INTERVAL_MS}ms`);
  if (winner) {
    console.log(
      `[LAG] 🏆 WINNER: ${winner.platform.toUpperCase()} lags ${winner.estimate.lagSeconds.toFixed(1)}s ` +
        `(r=${winner.estimate.correlation.toFixed(2)}) — biggest edge`
    );
  } else {
    console.log(`[LAG] 🏆 WINNER: none yet (no confident, positive-lag feed this window)`);
  }
  console.log(`[LAG] Leaderboard (longest data-source lag = biggest edge):`);
  ranked.forEach((r, i) => {
    const lag = r.estimate.lagSeconds.toFixed(1).padStart(5);
    const corr = r.estimate.correlation.toFixed(2);
    const conf = r.estimate.confident ? "✓" : "·";
    const stale = ((r.staleRatio ?? 0) * 100).toFixed(0);
    const fetchMs = r.avgFetchLatencyMs != null ? `${r.avgFetchLatencyMs.toFixed(0)}ms` : "—";
    console.log(
      `   ${i + 1}. ${conf} ${r.platform.padEnd(12)} lag=${lag}s  r=${corr}  stale=${stale}%  fetch=${fetchMs}  n=${r.samples}`
    );
  });

  // Publish: upsert latest leaderboard row per platform.
  const measuredAt = new Date().toISOString();
  const rows = ranked.map((r) => ({
    platform: r.platform,
    asset: ASSET,
    spot_source: spot.name,
    lag_seconds: Number(r.estimate.lagSeconds.toFixed(3)),
    correlation: Number(r.estimate.correlation.toFixed(4)),
    confident: r.estimate.confident,
    samples: r.samples ?? 0,
    sample_interval_ms: SAMPLE_INTERVAL_MS,
    stale_ratio: Number((r.staleRatio ?? 0).toFixed(4)),
    avg_fetch_latency_ms: r.avgFetchLatencyMs != null ? Number(r.avgFetchLatencyMs.toFixed(1)) : null,
    last_value: feeds.find((f) => f.name === r.platform)?.lastValue ?? null,
    measured_at: measuredAt,
  }));

  try {
    const { error } = await supabase
      .from("market_lag_measurements")
      .upsert(rows, { onConflict: "platform,asset" });
    if (error) console.error(`[LAG] Supabase upsert error: ${error.message}`);

    // Append the full ranking to history so the dashboard can chart how the
    // lag (and the winner) shifts over the day.
    const historyRows = ranked.map((r) => ({
      platform: r.platform,
      asset: ASSET,
      spot_source: spot.name,
      lag_seconds: Number(r.estimate.lagSeconds.toFixed(3)),
      correlation: Number(r.estimate.correlation.toFixed(4)),
      confident: r.estimate.confident,
      is_winner: winner?.platform === r.platform,
      measured_at: measuredAt,
    }));
    const { error: histErr } = await supabase.from("market_lag_history").insert(historyRows);
    if (histErr) console.error(`[LAG] Supabase history insert error: ${histErr.message}`);
  } catch (e) {
    console.error(`[LAG] Publish failed: ${e instanceof Error ? e.message : e}`);
  }
}

// ── Main loop ───────────────────────────────────────────
async function main() {
  console.log("═══════════════════════════════════════════════════════");
  console.log("  RICKY TRADES — Data-Source Lag Scanner");
  console.log("═══════════════════════════════════════════════════════");
  console.log(`[LAG] Asset:        ${ASSET}`);
  console.log(`[LAG] Spot source:  ${SPOT_SOURCE}`);
  console.log(`[LAG] Platforms:    ${ENABLED_PLATFORMS.join(", ")}`);
  console.log(`[LAG] Sample:       every ${SAMPLE_INTERVAL_MS}ms, window ${WINDOW_SAMPLES} samples`);
  console.log(`[LAG] Max lag:      ${MAX_LAG_SECONDS}s | min corr: ${MIN_CORRELATION}`);
  console.log(`[LAG] Emit:         every ${EMIT_INTERVAL_MS}ms`);
  console.log(`[LAG] Proxy:        ${proxyAgent ? "YES" : "NONE"}`);
  console.log("═══════════════════════════════════════════════════════");

  const feeds = buildFeeds();
  let lastEmit = 0;

  // Sampling loop — sample all feeds in parallel each tick.
  while (true) {
    const tickStart = Date.now();
    await Promise.all(feeds.map((f) => sampleFeed(f)));

    if (Date.now() - lastEmit >= EMIT_INTERVAL_MS) {
      lastEmit = Date.now();
      await emitMeasurements(feeds).catch((e) =>
        console.error(`[LAG] Emit error: ${e instanceof Error ? e.message : e}`)
      );
    }

    const elapsed = Date.now() - tickStart;
    await sleep(Math.max(0, SAMPLE_INTERVAL_MS - elapsed));
  }
}

main().catch((e) => {
  console.error("[LAG] Fatal:", e);
  process.exit(1);
});
