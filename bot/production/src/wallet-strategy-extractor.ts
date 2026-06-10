/**
 * RICKY TRADES — Prediction Market Wallet Strategy Extractor
 *
 * Pulls the top wallets from Polymarket (data-api leaderboard) and the top
 * users from Manifold (sorted by all-time profit), downloads their trade
 * history from the public APIs, computes a behavioral fingerprint for each
 * wallet, and classifies it into strategy archetypes:
 *
 *   MARKET_MAKER       — two-sided quoting, high trade count, balanced buy/sell
 *   ARB_BOT            — buys both outcomes of the same market (sum-to-one)
 *   NEWS_SNIPER        — bursty trading, short round-trip hold times
 *   WHALE_CONVICTION   — few, huge, concentrated directional bets (Théo style)
 *   LONGSHOT_FARMER    — accumulates <10¢ outcomes hoping for asymmetric payoff
 *   FAVORITE_GRINDER   — buys >90¢ outcomes for small steady yield (JuniorBot style)
 *   DIVERSIFIED_GRINDER— many uncorrelated markets, moderate sizing (Domer style)
 *   BOT_LIKE flag      — round-the-clock cadence / API-placed orders
 *
 * Output: console summary + JSON & Markdown reports in bot/production/reports/
 *
 * Usage:
 *   npm run strategies                      # both platforms
 *   PLATFORM=polymarket npm run strategies  # one platform
 *
 * Optional env:
 *   TOP_N=20                 wallets per platform
 *   TRADES_PER_WALLET=600    max trades fetched per wallet
 *   LEADERBOARD_WINDOW=all   1d | 7d | 30d | all (Polymarket)
 *
 * NOTE: requires outbound access to data-api.polymarket.com and
 * api.manifold.markets — run from the VPS, not a sandboxed environment.
 */

import "dotenv/config";
import * as fs from "fs";
import * as path from "path";
import { sleep } from "./utils";

// ══════════════════════════════════════════════════════════
//  CONFIG
// ══════════════════════════════════════════════════════════

const PLATFORM = (process.env.PLATFORM || "both").toLowerCase();
const TOP_N = parseInt(process.env.TOP_N || "20");
const TRADES_PER_WALLET = parseInt(process.env.TRADES_PER_WALLET || "600");
const LEADERBOARD_WINDOW = process.env.LEADERBOARD_WINDOW || "all";
const REQUEST_DELAY_MS = parseInt(process.env.REQUEST_DELAY_MS || "300");

const POLY_DATA_API = "https://data-api.polymarket.com";
const MANIFOLD_API = "https://api.manifold.markets/v0";
const REPORTS_DIR = path.join(__dirname, "..", "reports");

// ══════════════════════════════════════════════════════════
//  HTTP helper (retry on 429/5xx)
// ══════════════════════════════════════════════════════════

async function getJson(url: string, attempt = 0): Promise<any> {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= 4) throw new Error(`HTTP ${res.status} after retries: ${url}`);
      await sleep(1000 * 2 ** attempt);
      return getJson(url, attempt + 1);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
    return await res.json();
  } catch (err) {
    if (attempt >= 4) throw err;
    await sleep(1000 * 2 ** attempt);
    return getJson(url, attempt + 1);
  }
}

// ══════════════════════════════════════════════════════════
//  TYPES
// ══════════════════════════════════════════════════════════

interface NormalizedTrade {
  marketId: string;      // conditionId (Poly) or contractId (Manifold)
  outcome: string;       // YES / NO / outcome label
  side: "BUY" | "SELL";
  price: number;         // 0..1
  usdSize: number;       // notional in USD (mana for Manifold)
  timestamp: number;     // unix seconds
  title: string;
  isLimitOrder?: boolean;
  isApi?: boolean;
}

interface WalletFingerprint {
  platform: "polymarket" | "manifold";
  wallet: string;
  name: string;
  leaderboardPnl: number;
  leaderboardVolume: number;
  nTrades: number;
  totalNotional: number;
  avgTradeUsd: number;
  medianTradeUsd: number;
  buyRatio: number;            // share of trades that are buys
  avgEntryPrice: number;       // avg price on buys
  longshotShare: number;       // buys at <10¢
  favoriteShare: number;       // buys at >90¢
  midBandShare: number;        // buys at 25–75¢
  distinctMarkets: number;
  topMarketShare: number;      // notional share of single biggest market
  marketHHI: number;           // concentration index over markets (0..1)
  twoSidedMarketRatio: number; // markets where wallet both bought AND sold
  bothOutcomesRatio: number;   // markets where wallet bought BOTH outcomes
  medianHoldHours: number;     // first-buy → first-sell per market (round trips only)
  medianInterTradeMin: number;
  burstShare: number;          // trades within 60s of previous trade
  hourCoverage: number;        // distinct UTC hours-of-day traded / 24
  limitOrderShare: number;     // Manifold only
  apiBetShare: number;         // Manifold only
  categories: Record<string, number>; // notional share per inferred category
  archetypes: string[];
  notes: string[];
}

// ══════════════════════════════════════════════════════════
//  POLYMARKET EXTRACTION
// ══════════════════════════════════════════════════════════

async function fetchPolymarketLeaderboard(): Promise<Array<{ wallet: string; name: string; pnl: number; vol: number }>> {
  const urls = [
    `${POLY_DATA_API}/v1/leaderboard?window=${LEADERBOARD_WINDOW}&rankType=pnl&limit=${TOP_N}`,
    `${POLY_DATA_API}/leaderboard?window=${LEADERBOARD_WINDOW}&rankType=pnl&limit=${TOP_N}`,
  ];
  for (const url of urls) {
    try {
      const data = await getJson(url);
      const rows = Array.isArray(data) ? data : data?.leaderboard || data?.data || [];
      if (rows.length) {
        return rows.slice(0, TOP_N).map((r: any) => ({
          wallet: r.proxyWallet || r.wallet || r.address,
          name: r.userName || r.name || r.pseudonym || "anon",
          pnl: parseFloat(r.pnl ?? r.amount ?? 0),
          vol: parseFloat(r.vol ?? r.volume ?? 0),
        }));
      }
    } catch (err) {
      console.warn(`[POLY] Leaderboard endpoint failed (${url}): ${(err as Error).message}`);
    }
  }
  throw new Error("[POLY] All leaderboard endpoints failed");
}

async function fetchPolymarketTrades(wallet: string): Promise<NormalizedTrade[]> {
  const trades: NormalizedTrade[] = [];
  const pageSize = 100;
  for (let offset = 0; offset < TRADES_PER_WALLET; offset += pageSize) {
    const rows = await getJson(`${POLY_DATA_API}/trades?user=${wallet}&limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const t of rows) {
      const price = parseFloat(t.price ?? 0);
      const size = parseFloat(t.size ?? 0);
      trades.push({
        marketId: t.conditionId || t.market || t.slug || "unknown",
        outcome: t.outcome || "?",
        side: (t.side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY",
        price,
        usdSize: size * price,
        timestamp: Number(t.timestamp ?? t.matchTime ?? 0),
        title: t.title || t.eventSlug || t.slug || "",
      });
    }
    if (rows.length < pageSize) break;
    await sleep(REQUEST_DELAY_MS);
  }
  return trades;
}

// ══════════════════════════════════════════════════════════
//  MANIFOLD EXTRACTION
// ══════════════════════════════════════════════════════════

async function fetchManifoldTopUsers(): Promise<Array<{ wallet: string; name: string; pnl: number; vol: number }>> {
  // /v0/users is paginated by creation order — pull a few thousand and rank
  // by cached all-time profit client-side.
  const users: any[] = [];
  let before: string | undefined;
  for (let page = 0; page < 8; page++) {
    const url = `${MANIFOLD_API}/users?limit=1000${before ? `&before=${before}` : ""}`;
    const rows = await getJson(url);
    if (!Array.isArray(rows) || rows.length === 0) break;
    users.push(...rows);
    before = rows[rows.length - 1].id;
    if (rows.length < 1000) break;
    await sleep(REQUEST_DELAY_MS);
  }
  return users
    .filter((u) => u.profitCached?.allTime != null)
    .sort((a, b) => b.profitCached.allTime - a.profitCached.allTime)
    .slice(0, TOP_N)
    .map((u) => ({
      wallet: u.id,
      name: u.username || u.name || "anon",
      pnl: u.profitCached.allTime,
      vol: u.totalDeposits ?? 0,
    }));
}

async function fetchManifoldBets(userId: string): Promise<NormalizedTrade[]> {
  const trades: NormalizedTrade[] = [];
  let before: string | undefined;
  while (trades.length < TRADES_PER_WALLET) {
    const url = `${MANIFOLD_API}/bets?userId=${userId}&limit=1000${before ? `&before=${before}` : ""}`;
    const rows = await getJson(url);
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const b of rows) {
      if (b.isCancelled) continue;
      const amount = Math.abs(parseFloat(b.amount ?? 0));
      if (amount === 0) continue;
      trades.push({
        marketId: b.contractId,
        outcome: b.outcome || "?",
        // amount < 0 on Manifold = selling shares back
        side: parseFloat(b.amount) < 0 ? "SELL" : "BUY",
        price: parseFloat(b.probAfter ?? b.probBefore ?? 0.5),
        usdSize: amount,
        timestamp: Math.floor(Number(b.createdTime ?? 0) / 1000),
        title: "",
        isLimitOrder: b.limitProb != null,
        isApi: b.isApi === true,
      });
    }
    before = rows[rows.length - 1].id;
    if (rows.length < 1000) break;
    await sleep(REQUEST_DELAY_MS);
  }
  return trades.slice(0, TRADES_PER_WALLET);
}

// ══════════════════════════════════════════════════════════
//  FINGERPRINTING
// ══════════════════════════════════════════════════════════

const CATEGORY_KEYWORDS: Record<string, RegExp> = {
  politics: /election|president|senate|congress|trump|biden|harris|primary|poll|governor|parliament|impeach/i,
  sports: /nba|nfl|mlb|nhl|ufc|soccer|football|basketball|tennis|golf|match|game|win.*vs|champions league|premier league|super bowl|world cup/i,
  crypto: /bitcoin|btc|ethereum|eth|solana|sol |crypto|token|airdrop|etf/i,
  finance: /fed|rate|inflation|cpi|gdp|stock|s&p|nasdaq|recession|earnings/i,
  geopolitics: /war|ukraine|russia|israel|iran|china|taiwan|ceasefire|nato|sanction/i,
  entertainment: /oscar|grammy|movie|box office|album|tv|netflix|celebrity|taylor swift/i,
  science: /spacex|nasa|launch|ai |openai|gpt|climate|vaccine|nobel/i,
};

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function fingerprint(
  platform: "polymarket" | "manifold",
  entry: { wallet: string; name: string; pnl: number; vol: number },
  trades: NormalizedTrade[]
): WalletFingerprint {
  const fp: WalletFingerprint = {
    platform,
    wallet: entry.wallet,
    name: entry.name,
    leaderboardPnl: entry.pnl,
    leaderboardVolume: entry.vol,
    nTrades: trades.length,
    totalNotional: 0,
    avgTradeUsd: 0,
    medianTradeUsd: 0,
    buyRatio: 0,
    avgEntryPrice: 0,
    longshotShare: 0,
    favoriteShare: 0,
    midBandShare: 0,
    distinctMarkets: 0,
    topMarketShare: 0,
    marketHHI: 0,
    twoSidedMarketRatio: 0,
    bothOutcomesRatio: 0,
    medianHoldHours: 0,
    medianInterTradeMin: 0,
    burstShare: 0,
    hourCoverage: 0,
    limitOrderShare: 0,
    apiBetShare: 0,
    categories: {},
    archetypes: [],
    notes: [],
  };
  if (!trades.length) {
    fp.notes.push("no trades fetched");
    return fp;
  }

  const sizes = trades.map((t) => t.usdSize);
  fp.totalNotional = sizes.reduce((a, b) => a + b, 0);
  fp.avgTradeUsd = fp.totalNotional / trades.length;
  fp.medianTradeUsd = median(sizes);

  const buys = trades.filter((t) => t.side === "BUY");
  fp.buyRatio = buys.length / trades.length;
  if (buys.length) {
    fp.avgEntryPrice = buys.reduce((a, b) => a + b.price, 0) / buys.length;
    fp.longshotShare = buys.filter((t) => t.price < 0.1).length / buys.length;
    fp.favoriteShare = buys.filter((t) => t.price > 0.9).length / buys.length;
    fp.midBandShare = buys.filter((t) => t.price >= 0.25 && t.price <= 0.75).length / buys.length;
  }

  // ── market concentration ──
  const byMarket = new Map<string, { notional: number; buySides: Set<string>; hasBuy: boolean; hasSell: boolean; firstBuy: number; firstSell: number }>();
  for (const t of trades) {
    let m = byMarket.get(t.marketId);
    if (!m) {
      m = { notional: 0, buySides: new Set(), hasBuy: false, hasSell: false, firstBuy: Infinity, firstSell: Infinity };
      byMarket.set(t.marketId, m);
    }
    m.notional += t.usdSize;
    if (t.side === "BUY") {
      m.hasBuy = true;
      m.buySides.add(t.outcome);
      m.firstBuy = Math.min(m.firstBuy, t.timestamp);
    } else {
      m.hasSell = true;
      m.firstSell = Math.min(m.firstSell, t.timestamp);
    }
  }
  fp.distinctMarkets = byMarket.size;
  const notionals = [...byMarket.values()].map((m) => m.notional);
  fp.topMarketShare = Math.max(...notionals) / fp.totalNotional;
  fp.marketHHI = notionals.reduce((a, n) => a + (n / fp.totalNotional) ** 2, 0);

  let twoSided = 0;
  let bothOutcomes = 0;
  const holdHours: number[] = [];
  for (const m of byMarket.values()) {
    if (m.hasBuy && m.hasSell) {
      twoSided++;
      if (m.firstSell > m.firstBuy && m.firstBuy !== Infinity) {
        holdHours.push((m.firstSell - m.firstBuy) / 3600);
      }
    }
    if (m.buySides.size > 1) bothOutcomes++;
  }
  fp.twoSidedMarketRatio = twoSided / byMarket.size;
  fp.bothOutcomesRatio = bothOutcomes / byMarket.size;
  fp.medianHoldHours = median(holdHours);

  // ── cadence ──
  const ts = trades.map((t) => t.timestamp).filter((t) => t > 0).sort((a, b) => a - b);
  if (ts.length > 1) {
    const gaps = [];
    let bursts = 0;
    for (let i = 1; i < ts.length; i++) {
      const gap = ts[i] - ts[i - 1];
      gaps.push(gap);
      if (gap <= 60) bursts++;
    }
    fp.medianInterTradeMin = median(gaps) / 60;
    fp.burstShare = bursts / gaps.length;
  }
  fp.hourCoverage = new Set(ts.map((t) => new Date(t * 1000).getUTCHours())).size / 24;

  // ── Manifold-specific ──
  fp.limitOrderShare = trades.filter((t) => t.isLimitOrder).length / trades.length;
  fp.apiBetShare = trades.filter((t) => t.isApi).length / trades.length;

  // ── categories (Polymarket titles only) ──
  const catNotional: Record<string, number> = {};
  for (const t of trades) {
    if (!t.title) continue;
    let matched = "other";
    for (const [cat, re] of Object.entries(CATEGORY_KEYWORDS)) {
      if (re.test(t.title)) { matched = cat; break; }
    }
    catNotional[matched] = (catNotional[matched] || 0) + t.usdSize;
  }
  const catTotal = Object.values(catNotional).reduce((a, b) => a + b, 0);
  if (catTotal > 0) {
    for (const [cat, n] of Object.entries(catNotional)) fp.categories[cat] = n / catTotal;
  }

  classify(fp);
  return fp;
}

// ══════════════════════════════════════════════════════════
//  CLASSIFICATION
// ══════════════════════════════════════════════════════════

function classify(fp: WalletFingerprint): void {
  const a = fp.archetypes;
  const n = fp.notes;

  if (fp.bothOutcomesRatio > 0.25) {
    a.push("ARB_BOT");
    n.push(`buys both outcomes in ${(fp.bothOutcomesRatio * 100).toFixed(0)}% of markets (sum-to-one / merge arb)`);
  }
  if (fp.twoSidedMarketRatio > 0.5 && fp.nTrades >= 200 && fp.buyRatio > 0.35 && fp.buyRatio < 0.65) {
    a.push("MARKET_MAKER");
    n.push(`two-sided in ${(fp.twoSidedMarketRatio * 100).toFixed(0)}% of markets with balanced buy/sell flow`);
  }
  if (fp.limitOrderShare > 0.5) {
    if (!a.includes("MARKET_MAKER")) a.push("MARKET_MAKER");
    n.push(`${(fp.limitOrderShare * 100).toFixed(0)}% of bets are resting limit orders (liquidity provision)`);
  }
  if (fp.medianHoldHours > 0 && fp.medianHoldHours < 2 && fp.burstShare > 0.3) {
    a.push("NEWS_SNIPER");
    n.push(`median round-trip ${fp.medianHoldHours.toFixed(1)}h with ${(fp.burstShare * 100).toFixed(0)}% burst trades — reacts to events, exits fast`);
  }
  if (fp.nTrades < 150 && fp.avgTradeUsd > 5000 && fp.topMarketShare > 0.4 && fp.midBandShare > 0.4) {
    a.push("WHALE_CONVICTION");
    n.push(`${(fp.topMarketShare * 100).toFixed(0)}% of notional in one market at mid-band prices — high-conviction directional bet`);
  }
  if (fp.longshotShare > 0.4) {
    a.push("LONGSHOT_FARMER");
    n.push(`${(fp.longshotShare * 100).toFixed(0)}% of buys below 10¢ — asymmetric payoff hunting`);
  }
  if (fp.favoriteShare > 0.4) {
    a.push("FAVORITE_GRINDER");
    n.push(`${(fp.favoriteShare * 100).toFixed(0)}% of buys above 90¢ — collecting near-certain yield`);
  }
  if (fp.distinctMarkets > 50 && fp.marketHHI < 0.05 && !a.includes("MARKET_MAKER")) {
    a.push("DIVERSIFIED_GRINDER");
    n.push(`${fp.distinctMarkets} markets, HHI ${fp.marketHHI.toFixed(3)} — edge spread across many uncorrelated events`);
  }
  if (fp.hourCoverage > 0.85 || fp.apiBetShare > 0.5) {
    a.push("BOT_LIKE");
    n.push(
      fp.apiBetShare > 0.5
        ? `${(fp.apiBetShare * 100).toFixed(0)}% of bets placed via API`
        : `active in ${Math.round(fp.hourCoverage * 24)}/24 UTC hours — automated cadence`
    );
  }
  if (!a.length) {
    a.push("UNCLASSIFIED");
    n.push("no dominant pattern — likely discretionary/event-based trader");
  }
}

// ══════════════════════════════════════════════════════════
//  REPORTING
// ══════════════════════════════════════════════════════════

function pct(x: number): string {
  return `${(x * 100).toFixed(0)}%`;
}

function writeReports(fingerprints: WalletFingerprint[]): void {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const jsonPath = path.join(REPORTS_DIR, `wallet-strategies-${date}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(fingerprints, null, 2));

  const lines: string[] = [
    `# Wallet Strategy Report — ${date}`,
    "",
    `Analyzed ${fingerprints.length} top wallets. Archetype definitions in docs/prediction-market-wallet-strategies.md.`,
    "",
  ];
  for (const platform of ["polymarket", "manifold"] as const) {
    const rows = fingerprints.filter((f) => f.platform === platform);
    if (!rows.length) continue;
    lines.push(`## ${platform === "polymarket" ? "Polymarket" : "Manifold"}`, "");
    lines.push("| Wallet | PnL | Trades | Avg size | Entry px | Markets | Archetypes |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const f of rows) {
      lines.push(
        `| ${f.name} | ${Math.round(f.leaderboardPnl).toLocaleString()} | ${f.nTrades} | ${Math.round(f.avgTradeUsd).toLocaleString()} | ${f.avgEntryPrice.toFixed(2)} | ${f.distinctMarkets} | ${f.archetypes.join(", ")} |`
      );
    }
    lines.push("");
    for (const f of rows) {
      lines.push(`### ${f.name} (${f.wallet.slice(0, 10)}…)`);
      lines.push(`- Buy ratio ${pct(f.buyRatio)}, longshot ${pct(f.longshotShare)}, favorite ${pct(f.favoriteShare)}, mid-band ${pct(f.midBandShare)}`);
      lines.push(`- Two-sided markets ${pct(f.twoSidedMarketRatio)}, both-outcomes ${pct(f.bothOutcomesRatio)}, median hold ${f.medianHoldHours.toFixed(1)}h`);
      lines.push(`- Cadence: median gap ${f.medianInterTradeMin.toFixed(1)}min, bursts ${pct(f.burstShare)}, hour coverage ${pct(f.hourCoverage)}`);
      const cats = Object.entries(f.categories).sort((a, b) => b[1] - a[1]).slice(0, 3);
      if (cats.length) lines.push(`- Categories: ${cats.map(([c, s]) => `${c} ${pct(s)}`).join(", ")}`);
      for (const note of f.notes) lines.push(`- ${note}`);
      lines.push("");
    }
  }
  const mdPath = path.join(REPORTS_DIR, `wallet-strategies-${date}.md`);
  fs.writeFileSync(mdPath, lines.join("\n"));
  console.log(`\n[REPORT] Wrote ${jsonPath}`);
  console.log(`[REPORT] Wrote ${mdPath}`);
}

// ══════════════════════════════════════════════════════════
//  MAIN
// ══════════════════════════════════════════════════════════

async function run(): Promise<void> {
  const fingerprints: WalletFingerprint[] = [];

  if (PLATFORM === "both" || PLATFORM === "polymarket") {
    console.log(`[POLY] Fetching top ${TOP_N} wallets (window=${LEADERBOARD_WINDOW})…`);
    const leaders = await fetchPolymarketLeaderboard();
    for (const [i, entry] of leaders.entries()) {
      try {
        console.log(`[POLY] (${i + 1}/${leaders.length}) ${entry.name} ${entry.wallet.slice(0, 10)}… pnl=$${Math.round(entry.pnl).toLocaleString()}`);
        const trades = await fetchPolymarketTrades(entry.wallet);
        const fp = fingerprint("polymarket", entry, trades);
        fingerprints.push(fp);
        console.log(`        ${trades.length} trades → ${fp.archetypes.join(", ")}`);
      } catch (err) {
        console.warn(`[POLY] Failed for ${entry.wallet}: ${(err as Error).message}`);
      }
      await sleep(REQUEST_DELAY_MS);
    }
  }

  if (PLATFORM === "both" || PLATFORM === "manifold") {
    console.log(`[MANIFOLD] Ranking users by all-time profit…`);
    const leaders = await fetchManifoldTopUsers();
    for (const [i, entry] of leaders.entries()) {
      try {
        console.log(`[MANIFOLD] (${i + 1}/${leaders.length}) ${entry.name} profit=M${Math.round(entry.pnl).toLocaleString()}`);
        const trades = await fetchManifoldBets(entry.wallet);
        const fp = fingerprint("manifold", entry, trades);
        fingerprints.push(fp);
        console.log(`        ${trades.length} bets → ${fp.archetypes.join(", ")}`);
      } catch (err) {
        console.warn(`[MANIFOLD] Failed for ${entry.name}: ${(err as Error).message}`);
      }
      await sleep(REQUEST_DELAY_MS);
    }
  }

  if (!fingerprints.length) {
    console.error("No wallets analyzed — check network access to the public APIs.");
    process.exit(1);
  }
  writeReports(fingerprints);

  // console summary
  const counts: Record<string, number> = {};
  for (const f of fingerprints) for (const arc of f.archetypes) counts[arc] = (counts[arc] || 0) + 1;
  console.log("\n═══ Archetype distribution ═══");
  for (const [arc, c] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${arc.padEnd(20)} ${c}`);
  }
}

run().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
