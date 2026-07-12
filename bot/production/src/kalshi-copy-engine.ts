/**
 * RICKY TRADES — Kalshi Copy-Trading Engine
 *
 * Copies the best *currently-active* traders from Kalshi's public social
 * leaderboard into your own Kalshi account.
 *
 * How it works (read the honest caveats in KALSHI-COPY.md):
 *   1. Pull the leaderboard, keep the top-N who are ACTIVE right now.
 *   2. Poll each followed trader's PUBLIC open positions on an interval.
 *   3. Diff against the last snapshot → detect new/increased entries (and exits).
 *   4. Mirror new entries into your account with FIXED-$ sizing.
 *
 * This is poll-and-mirror, not instant — you fill slightly after they do.
 * It only sees traders who opted into public positions on Kalshi social.
 *
 * MODES
 *   npm run copy:study   → one-shot: rank top traders + profile their strategy.
 *   npm run copy         → continuous. SHADOW (paper) by default; set
 *                          KALSHI_COPY_LIVE=true to place REAL orders.
 */

import * as fs from "fs";
import * as path from "path";
import { CONFIG } from "./config";
import { sleep } from "./utils";
import {
  getLeaderboard,
  getTraderPositions,
  type LeaderboardEntry,
  type PublicPosition,
  type TraderSnapshot,
} from "./kalshi-social";
import * as kalshi from "./kalshi-client";

const TAG = "[COPY]";
const LIVE = CONFIG.KALSHI_COPY_LIVE;
const STATE_DIR = path.join(__dirname, "..", "state");
const STATE_FILE = path.join(STATE_DIR, "kalshi-copy-state.json");

// ── Persistent state (survives restarts; used for position diffing) ──────
interface CopyState {
  // key: `${username}::${ticker}::${side}` → last seen contract count
  traderPositions: Record<string, number>;
  // markets we've copied → our contract count (so we can size exits / avoid dupes)
  ourPositions: Record<string, { ticker: string; side: "yes" | "no"; count: number; from: string; enteredMs: number }>;
  spentTodayUsd: number;
  spentDay: string; // YYYY-MM-DD
}

function loadState(): CopyState {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { traderPositions: {}, ourPositions: {}, spentTodayUsd: 0, spentDay: today() };
  }
}
function saveState(s: CopyState) {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ── Strategy profiling ──────────────────────────────────
const CATEGORY_HINTS: Array<[RegExp, string]> = [
  [/PRES|SENATE|HOUSE|GOV|ELECT|POLI|CONGRESS|TRUMP|BIDEN|PARTY/i, "Politics"],
  [/CPI|FED|GDP|JOBS|NFP|RATE|INX|SPX|NASDAQ|ECON|INFL/i, "Economics/Indices"],
  [/NFL|NBA|MLB|NHL|UFC|SOCCER|GAME|WIN|CHAMP|SPORT/i, "Sports"],
  [/HIGH|TEMP|RAIN|SNOW|WEATHER|CLIMATE/i, "Weather"],
  [/BTC|ETH|CRYPTO|COIN|SOL|DOGE/i, "Crypto"],
];

function inferCategory(p: PublicPosition): string {
  if (p.category) return p.category;
  const hay = `${p.ticker} ${p.eventTicker || ""} ${p.title || ""}`;
  for (const [re, cat] of CATEGORY_HINTS) if (re.test(hay)) return cat;
  return "Other";
}

interface TraderProfile {
  username: string;
  rank: number;
  profitUsd: number | null;
  active: boolean;
  openPositions: number;
  totalContracts: number;
  yesBiasPct: number; // % of positions on YES
  avgEntryCents: number | null;
  topCategory: string;
  categoryBreakdown: Record<string, number>;
  styleLabel: string;
}

function profileTrader(entry: LeaderboardEntry, snap: TraderSnapshot, activeWithinMs: number): TraderProfile {
  const positions = snap.positions;
  const now = Date.now();
  const cats: Record<string, number> = {};
  let yesCount = 0;
  let priceSum = 0;
  let priceN = 0;
  let totalContracts = 0;
  let mostRecent = entry.lastActiveMs || 0;

  for (const p of positions) {
    const c = inferCategory(p);
    cats[c] = (cats[c] || 0) + 1;
    if (p.side === "yes") yesCount++;
    if (p.avgPriceCents != null) {
      priceSum += p.avgPriceCents;
      priceN++;
    }
    totalContracts += p.count;
    if (p.updatedMs && p.updatedMs > mostRecent) mostRecent = p.updatedMs;
  }

  const topCategory = Object.entries(cats).sort((a, b) => b[1] - a[1])[0]?.[0] || "Unknown";
  const avgEntry = priceN ? priceSum / priceN : null;
  const yesBias = positions.length ? (yesCount / positions.length) * 100 : 0;
  const concentration = Object.keys(cats).length;

  // Heuristic style label
  let style = "Diversified";
  if (positions.length === 0) style = "Flat (no open positions)";
  else if (concentration === 1) style = `${topCategory} specialist`;
  else if (avgEntry != null && avgEntry >= 75) style = "Favorite-buyer (high-prob, low-variance)";
  else if (avgEntry != null && avgEntry <= 30) style = "Longshot/contrarian (low-prob, high-variance)";
  else if (positions.length >= 15) style = "High-turnover / broad book";

  return {
    username: entry.username,
    rank: entry.rank,
    profitUsd: entry.profitUsd,
    active: mostRecent > 0 ? now - mostRecent <= activeWithinMs : positions.length > 0,
    openPositions: positions.length,
    totalContracts,
    yesBiasPct: Math.round(yesBias),
    avgEntryCents: avgEntry != null ? Math.round(avgEntry) : null,
    topCategory,
    categoryBreakdown: cats,
    styleLabel: style,
  };
}

// ── STUDY MODE: rank + profile top active traders ────────
async function runStudy() {
  console.log("═══════════════════════════════════════════════════════");
  console.log("  RICKY TRADES — Kalshi Copy Bot :: STUDY MODE");
  console.log("═══════════════════════════════════════════════════════");
  console.log(`${TAG} Source: ${CONFIG.KALSHI_LEADERBOARD_SOURCE} | window: ${CONFIG.KALSHI_LEADERBOARD_WINDOW}`);
  console.log(`${TAG} Fetching top ${CONFIG.KALSHI_TOP_N} traders…`);

  const activeWithinMs = CONFIG.KALSHI_ACTIVE_WITHIN_HRS * 3600 * 1000;
  let board: LeaderboardEntry[];
  try {
    board = await getLeaderboard(CONFIG.KALSHI_TOP_N);
  } catch (e: any) {
    console.error(`${TAG} ❌ Could not fetch leaderboard: ${e?.message || e}`);
    console.error(`${TAG} If source=native, the social endpoint path may have changed.`);
    console.error(`${TAG} Fix KALSHI_SOCIAL_BASE / KALSHI_LEADERBOARD_PATH, or set`);
    console.error(`${TAG} KALSHI_LEADERBOARD_SOURCE=manual and list usernames in KALSHI_FOLLOW_USERS.`);
    return;
  }

  const profiles: TraderProfile[] = [];
  for (const entry of board) {
    try {
      const snap = await getTraderPositions(entry.username);
      profiles.push(profileTrader(entry, snap, activeWithinMs));
    } catch (e: any) {
      console.log(`${TAG} ⚠️  ${entry.username}: could not fetch positions (${e?.message || e})`);
      profiles.push(profileTrader(entry, { username: entry.username, positions: [], fetchedMs: Date.now() }, activeWithinMs));
    }
    await sleep(CONFIG.KALSHI_SOCIAL_THROTTLE_MS);
  }

  const active = profiles.filter((p) => p.active);
  console.log("");
  console.log(`${TAG} ${active.length}/${profiles.length} top traders are ACTIVE (traded in last ${CONFIG.KALSHI_ACTIVE_WITHIN_HRS}h)`);
  console.log("───────────────────────────────────────────────────────");
  for (const p of profiles) {
    const flag = p.active ? "🟢 ACTIVE " : "⚪ idle   ";
    const profit = p.profitUsd != null ? `$${p.profitUsd.toLocaleString()}` : "n/a";
    console.log(`${flag} #${String(p.rank).padStart(2)} @${p.username}`);
    console.log(`         profit(${CONFIG.KALSHI_LEADERBOARD_WINDOW}): ${profit} | open: ${p.openPositions} pos / ${p.totalContracts} contracts`);
    console.log(`         style: ${p.styleLabel}`);
    console.log(`         YES-bias: ${p.yesBiasPct}% | avg entry: ${p.avgEntryCents != null ? p.avgEntryCents + "¢" : "n/a"} | top: ${p.topCategory}`);
    const cats = Object.entries(p.categoryBreakdown).sort((a, b) => b[1] - a[1]);
    if (cats.length) console.log(`         book: ${cats.map(([c, n]) => `${c}×${n}`).join(", ")}`);
    console.log("");
  }
  console.log("───────────────────────────────────────────────────────");
  console.log(`${TAG} Recommendation: to shadow the active names above, set`);
  console.log(`${TAG}   KALSHI_LEADERBOARD_SOURCE=manual`);
  console.log(`${TAG}   KALSHI_FOLLOW_USERS=${active.slice(0, 5).map((p) => p.username).join(",")}`);
  console.log(`${TAG} then run \`npm run copy\` (shadow/paper) to check the edge is real`);
  console.log(`${TAG} BEFORE setting KALSHI_COPY_LIVE=true.`);
}

// ── COPY MODE: shadow / live ─────────────────────────────
function key(username: string, ticker: string, side: string) {
  return `${username}::${ticker}::${side}`;
}

async function mirrorEntry(
  state: CopyState,
  username: string,
  p: PublicPosition,
  addedContracts: number,
): Promise<void> {
  // Fixed-$ sizing: size OUR order off the current market ask, not their size.
  let askCents: number | null = null;
  try {
    const mkt = await kalshi.getMarket(p.ticker);
    if (!mkt || mkt.status !== "active") {
      console.log(`${TAG} ⏭  ${p.ticker} not tradeable (status=${mkt?.status || "unknown"}) — skip`);
      return;
    }
    askCents = p.side === "yes" ? mkt.yes_ask : mkt.no_ask;
  } catch (e: any) {
    console.log(`${TAG} ⚠️  couldn't price ${p.ticker}: ${e?.message || e}`);
    return;
  }
  if (!askCents || askCents <= 0 || askCents >= 100) {
    console.log(`${TAG} ⏭  ${p.ticker} ${p.side} has no valid ask (${askCents}¢) — skip`);
    return;
  }

  // Daily spend guard
  if (state.spentDay !== today()) {
    state.spentDay = today();
    state.spentTodayUsd = 0;
  }
  if (state.spentTodayUsd >= CONFIG.KALSHI_DAILY_MAX_USD) {
    console.log(`${TAG} 🛑 daily spend cap hit ($${CONFIG.KALSHI_DAILY_MAX_USD}) — skipping ${p.ticker}`);
    return;
  }

  // Size off the LIMIT price we'll actually pay (ask + slippage), NOT the raw
  // ask — otherwise the slippage buffer inflates real spend above the fixed $
  // (e.g. at a 1¢ ask, +3¢ slippage would 4× the cost). This guarantees the
  // worst-case fill costs <= KALSHI_FIXED_USD.
  const limitCents = Math.min(99, askCents + CONFIG.KALSHI_MAX_SLIPPAGE_CENTS);
  const contracts = Math.max(1, Math.floor((CONFIG.KALSHI_FIXED_USD * 100) / limitCents));
  const costUsd = (contracts * limitCents) / 100;

  console.log(
    `${TAG} 📈 SIGNAL @${username} ${p.side.toUpperCase()} ${p.ticker} (+${addedContracts} theirs) ` +
      `→ ${LIVE ? "LIVE" : "SHADOW"} buy ${contracts} @ ≤${limitCents}¢ (~$${costUsd.toFixed(2)})`,
  );

  if (LIVE) {
    try {
      const res = await kalshi.placeOrder({
        ticker: p.ticker,
        side: p.side,
        action: "buy",
        count: contracts,
        type: "limit",
        priceCents: limitCents,
      });
      console.log(`${TAG} ✅ order placed: ${JSON.stringify(res?.order?.order_id || res).slice(0, 120)}`);
    } catch (e: any) {
      console.error(`${TAG} ❌ order failed for ${p.ticker}: ${e?.message || e}`);
      return;
    }
  }

  // Record (both shadow + live) so we don't re-copy and can size exits.
  const ok = key(username, p.ticker, p.side);
  const prev = state.ourPositions[ok];
  state.ourPositions[ok] = {
    ticker: p.ticker,
    side: p.side,
    count: (prev?.count || 0) + contracts,
    from: username,
    enteredMs: Date.now(),
  };
  state.spentTodayUsd += costUsd;
}

async function handleExit(state: CopyState, username: string, ticker: string, side: "yes" | "no") {
  const ok = key(username, ticker, side);
  const held = state.ourPositions[ok];
  if (!held || held.count <= 0) return;
  console.log(`${TAG} 📉 EXIT  @${username} closed ${side.toUpperCase()} ${ticker} → ${LIVE ? "LIVE" : "SHADOW"} sell ${held.count}`);
  if (LIVE) {
    try {
      const mkt = await kalshi.getMarket(ticker);
      const bid = side === "yes" ? mkt?.yes_bid : mkt?.no_bid;
      const limitCents = Math.max(1, (bid || 1) - CONFIG.KALSHI_MAX_SLIPPAGE_CENTS);
      await kalshi.placeOrder({ ticker, side, action: "sell", count: held.count, type: "limit", priceCents: limitCents });
      console.log(`${TAG} ✅ exit order placed for ${ticker}`);
    } catch (e: any) {
      console.error(`${TAG} ❌ exit failed for ${ticker}: ${e?.message || e}`);
      return;
    }
  }
  delete state.ourPositions[ok];
}

async function pollOnce(state: CopyState, followed: string[]) {
  for (const username of followed) {
    let snap: TraderSnapshot;
    try {
      snap = await getTraderPositions(username);
    } catch (e: any) {
      console.log(`${TAG} ⚠️  @${username} fetch failed: ${e?.message || e}`);
      continue;
    }

    const seenKeys = new Set<string>();
    for (const p of snap.positions) {
      const k = key(username, p.ticker, p.side);
      seenKeys.add(k);
      const prevCount = state.traderPositions[k] || 0;
      const added = p.count - prevCount;
      state.traderPositions[k] = p.count;
      if (added > 0) {
        // Skip re-entry we already fully mirrored this session; only act on growth.
        await mirrorEntry(state, username, p, added);
      }
    }

    // Detect exits: keys we had for this trader that vanished from the snapshot.
    for (const k of Object.keys(state.traderPositions)) {
      if (!k.startsWith(`${username}::`)) continue;
      if (seenKeys.has(k)) continue;
      if (state.traderPositions[k] > 0) {
        const [, ticker, side] = k.split("::");
        state.traderPositions[k] = 0;
        if (CONFIG.KALSHI_COPY_EXITS) await handleExit(state, username, ticker, side as "yes" | "no");
      }
    }

    await sleep(CONFIG.KALSHI_SOCIAL_THROTTLE_MS);
  }
  saveState(state);
}

async function runCopy() {
  console.log("═══════════════════════════════════════════════════════");
  console.log(`  RICKY TRADES — Kalshi Copy Bot :: ${LIVE ? "🔴 LIVE" : "🟡 SHADOW (paper)"}`);
  console.log("═══════════════════════════════════════════════════════");
  console.log(`${TAG} Source: ${CONFIG.KALSHI_LEADERBOARD_SOURCE} | fixed size: $${CONFIG.KALSHI_FIXED_USD}/trade`);
  console.log(`${TAG} Poll interval: ${CONFIG.KALSHI_POLL_INTERVAL_MS / 1000}s | daily cap: $${CONFIG.KALSHI_DAILY_MAX_USD}`);
  console.log(`${TAG} Copy exits: ${CONFIG.KALSHI_COPY_EXITS} | max slippage: ${CONFIG.KALSHI_MAX_SLIPPAGE_CENTS}¢`);

  if (LIVE) {
    if (!kalshi.hasCredentials()) {
      console.error(`${TAG} ❌ LIVE mode needs KALSHI_API_KEY_ID + private key. Aborting.`);
      process.exit(1);
    }
    try {
      const bal = await kalshi.getBalance();
      console.log(`${TAG} 💰 Account balance: $${(bal / 100).toFixed(2)}`);
    } catch (e: any) {
      console.error(`${TAG} ❌ Could not reach Kalshi account (auth?). ${e?.message || e}`);
      process.exit(1);
    }
  } else {
    console.log(`${TAG} SHADOW mode: detecting + logging copies, placing NO real orders.`);
  }

  // Resolve who to follow.
  const activeWithinMs = CONFIG.KALSHI_ACTIVE_WITHIN_HRS * 3600 * 1000;
  let followed: string[] = [];
  if (CONFIG.KALSHI_LEADERBOARD_SOURCE === "manual" && CONFIG.KALSHI_FOLLOW_USERS.length) {
    followed = CONFIG.KALSHI_FOLLOW_USERS;
  } else {
    try {
      const board = await getLeaderboard(CONFIG.KALSHI_TOP_N);
      // Keep only active names.
      for (const e of board) {
        try {
          const snap = await getTraderPositions(e.username);
          const prof = profileTrader(e, snap, activeWithinMs);
          if (prof.active) followed.push(e.username);
        } catch {
          /* skip */
        }
        await sleep(CONFIG.KALSHI_SOCIAL_THROTTLE_MS);
      }
    } catch (e: any) {
      console.error(`${TAG} ❌ leaderboard fetch failed: ${e?.message || e}. Set KALSHI_FOLLOW_USERS manually.`);
      process.exit(1);
    }
  }

  if (!followed.length) {
    console.error(`${TAG} ❌ No traders to follow. Run \`npm run copy:study\` and set KALSHI_FOLLOW_USERS.`);
    process.exit(1);
  }
  console.log(`${TAG} 👥 Following ${followed.length}: ${followed.map((u) => "@" + u).join(", ")}`);
  console.log("───────────────────────────────────────────────────────");

  const state = loadState();
  // Prime baseline on first run so we don't mass-copy every existing position.
  const primed = Object.keys(state.traderPositions).length > 0;
  if (!primed) {
    console.log(`${TAG} First run — priming baseline (existing positions are NOT copied; only NEW trades from here).`);
    for (const username of followed) {
      try {
        const snap = await getTraderPositions(username);
        for (const p of snap.positions) state.traderPositions[key(username, p.ticker, p.side)] = p.count;
      } catch {
        /* ignore */
      }
      await sleep(CONFIG.KALSHI_SOCIAL_THROTTLE_MS);
    }
    saveState(state);
    console.log(`${TAG} Baseline primed. Watching for new trades…`);
  }

  // Main loop
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      await pollOnce(state, followed);
    } catch (e: any) {
      console.error(`${TAG} loop error: ${e?.message || e}`);
    }
    await sleep(CONFIG.KALSHI_POLL_INTERVAL_MS);
  }
}

// ── Entrypoint ──────────────────────────────────────────
const mode = process.argv[2] || "copy";
if (mode === "study") {
  runStudy().catch((e) => {
    console.error(`${TAG} fatal: ${e?.message || e}`);
    process.exit(1);
  });
} else {
  runCopy().catch((e) => {
    console.error(`${TAG} fatal: ${e?.message || e}`);
    process.exit(1);
  });
}
