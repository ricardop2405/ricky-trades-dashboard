/**
 * RICKY TRADES — Kalshi Social / Leaderboard Adapter
 *
 * WHY THIS IS SEPARATE FROM kalshi-client.ts:
 *   Kalshi's OFFICIAL Trade API is anonymous. The public trade feed never
 *   tells you *who* traded, and there is no documented endpoint for the
 *   leaderboard or another user's positions. That data only exists behind
 *   Kalshi's *social* website (kalshi.com/social/leaderboard), which top,
 *   ID-verified traders opt into making public.
 *
 *   So copy-trading depends on this social layer, which is UNDOCUMENTED and
 *   can change without notice. To stay robust we support several
 *   interchangeable sources, chosen with KALSHI_LEADERBOARD_SOURCE:
 *
 *     "native"  → hit Kalshi's own social endpoints (best-effort; paths are
 *                 env-overridable via KALSHI_SOCIAL_BASE / *_PATH so you can
 *                 fix them in one place if Kalshi moves them).
 *     "apify"   → use a maintained Apify scraper actor (needs APIFY_TOKEN).
 *     "manual"  → you paste usernames you picked off the leaderboard, and we
 *                 pull each one's public profile/positions. Most reliable.
 *
 *   All sources normalize to the SAME shapes below, so the engine doesn't
 *   care which one produced the data.
 */

import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { CONFIG } from "./config";
import { sleep } from "./utils";

const PROXY_URL =
  process.env.KALSHI_PROXY_URL || process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.ALL_PROXY || "";
let proxyAgent: any = null;
if (PROXY_URL && !PROXY_URL.includes("your-proxy") && !PROXY_URL.includes("placeholder")) {
  proxyAgent = PROXY_URL.startsWith("socks") ? new SocksProxyAgent(PROXY_URL) : new HttpsProxyAgent(PROXY_URL);
}

// ── Normalized shapes ───────────────────────────────────
export interface LeaderboardEntry {
  username: string;
  rank: number;
  /** Realized profit over the window, in USD (best-effort — may be null). */
  profitUsd: number | null;
  volumeUsd: number | null;
  /** Last time this trader was seen active, epoch ms (best-effort). */
  lastActiveMs: number | null;
}

export interface PublicPosition {
  ticker: string; // market ticker
  eventTicker?: string;
  title?: string;
  category?: string;
  side: "yes" | "no";
  count: number; // contracts held (absolute)
  avgPriceCents: number | null; // their entry price if exposed
  updatedMs: number | null; // when the position last changed, epoch ms
}

export interface TraderSnapshot {
  username: string;
  positions: PublicPosition[];
  fetchedMs: number;
}

// ── Fetch helper ────────────────────────────────────────
async function getJson(url: string, headers: Record<string, string> = {}): Promise<any> {
  const maxRetries = 3;
  let lastErr: any = null;
  const baseHeaders = {
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (compatible; ricky-copy-bot/1.0)",
    ...headers,
  };
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      let res: Response;
      if (proxyAgent) {
        const nodeFetch = (await import("node-fetch")).default;
        res = (await nodeFetch(url, { headers: baseHeaders, agent: proxyAgent, signal: controller.signal } as any)) as unknown as Response;
      } else {
        res = await fetch(url, { headers: baseHeaders, signal: controller.signal });
      }
      clearTimeout(timer);
      const text = await res.text();
      if (!res.ok) {
        if ((res.status === 429 || res.status >= 500) && attempt < maxRetries - 1) {
          await sleep(1000 * Math.pow(2, attempt));
          continue;
        }
        // Non-retryable HTTP error (e.g. 403/404 — likely a moved/blocked
        // endpoint). Surface immediately instead of burning retries.
        const httpErr: any = new Error(`social ${res.status}: ${text.slice(0, 200)} (url: ${url})`);
        httpErr.noRetry = true;
        throw httpErr;
      }
      return text ? JSON.parse(text) : {};
    } catch (err: any) {
      lastErr = err;
      if (err?.noRetry) throw err;
      if (attempt < maxRetries - 1) {
        await sleep(1000 * Math.pow(2, attempt));
        continue;
      }
    }
  }
  throw lastErr || new Error("getJson failed");
}

// Pull a value from an object trying several likely key names (defensive
// against undocumented/renamed fields).
function pick(obj: any, keys: string[], fallback: any = null): any {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return fallback;
}

function toMs(v: any): number | null {
  if (v == null) return null;
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v; // seconds vs ms
  const t = Date.parse(v);
  return isNaN(t) ? null : t;
}

function normalizePosition(raw: any): PublicPosition | null {
  const ticker = pick(raw, ["ticker", "market_ticker", "marketTicker"]);
  if (!ticker) return null;
  const rawCount = Number(pick(raw, ["position", "count", "quantity", "shares"], 0));
  // Kalshi encodes side in sign of position on some endpoints; positive = yes.
  let side: "yes" | "no" = pick(raw, ["side"], null);
  let count = Math.abs(rawCount);
  if (!side) side = rawCount >= 0 ? "yes" : "no";
  side = String(side).toLowerCase() === "no" ? "no" : "yes";
  return {
    ticker,
    eventTicker: pick(raw, ["event_ticker", "eventTicker"]),
    title: pick(raw, ["title", "market_title", "name"]),
    category: pick(raw, ["category"]),
    side,
    count,
    avgPriceCents: (() => {
      const p = pick(raw, ["avg_price", "average_price", "entry_price", "avgPriceCents"]);
      return p == null ? null : Number(p);
    })(),
    updatedMs: toMs(pick(raw, ["updated_ts", "updated_time", "last_updated", "updatedAt", "ts"])),
  };
}

// ═══════════════════════════════════════════════════════
//  SOURCE: native (Kalshi's own social endpoints)
// ═══════════════════════════════════════════════════════
async function nativeLeaderboard(limit: number): Promise<LeaderboardEntry[]> {
  // Best-effort. Override KALSHI_SOCIAL_BASE / KALSHI_LEADERBOARD_PATH if Kalshi
  // has moved these — inspect the XHR calls on kalshi.com/social/leaderboard.
  const url =
    `${CONFIG.KALSHI_SOCIAL_BASE}${CONFIG.KALSHI_LEADERBOARD_PATH}` +
    `?period=${encodeURIComponent(CONFIG.KALSHI_LEADERBOARD_WINDOW)}&limit=${limit}`;
  const data = await getJson(url);
  const rows: any[] =
    pick(data, ["leaderboard", "entries", "members", "results", "data"], Array.isArray(data) ? data : []) || [];
  return rows.slice(0, limit).map((r: any, i: number) => ({
    username: pick(r, ["username", "handle", "user", "name", "display_name"], `trader_${i + 1}`),
    rank: Number(pick(r, ["rank", "position"], i + 1)),
    profitUsd: (() => {
      const p = pick(r, ["profit", "pnl", "realized_pnl", "profit_usd"]);
      return p == null ? null : Number(p) / (String(p).includes(".") ? 1 : 100); // cents→usd if integer
    })(),
    volumeUsd: (() => {
      const v = pick(r, ["volume", "volume_usd", "traded"]);
      return v == null ? null : Number(v) / (String(v).includes(".") ? 1 : 100);
    })(),
    lastActiveMs: toMs(pick(r, ["last_active", "last_trade_ts", "updated_ts", "last_seen"])),
  }));
}

async function nativePositions(username: string): Promise<TraderSnapshot> {
  const url =
    `${CONFIG.KALSHI_SOCIAL_BASE}` +
    CONFIG.KALSHI_POSITIONS_PATH.replace("{username}", encodeURIComponent(username));
  const data = await getJson(url);
  const rows: any[] =
    pick(data, ["positions", "market_positions", "open_positions", "results", "data"], Array.isArray(data) ? data : []) ||
    [];
  const positions = rows.map(normalizePosition).filter(Boolean) as PublicPosition[];
  return { username, positions, fetchedMs: Date.now() };
}

// ═══════════════════════════════════════════════════════
//  SOURCE: apify (maintained third-party scraper)
// ═══════════════════════════════════════════════════════
async function apifyRun(actor: string, input: any): Promise<any[]> {
  if (!CONFIG.APIFY_TOKEN) throw new Error("APIFY_TOKEN required for apify source");
  const url = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${CONFIG.APIFY_TOKEN}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000); // scrapers are slow
  const init: any = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: controller.signal,
  };
  let res: Response;
  if (proxyAgent) {
    const nodeFetch = (await import("node-fetch")).default;
    res = (await nodeFetch(url, { ...init, agent: proxyAgent } as any)) as unknown as Response;
  } else {
    res = await fetch(url, init);
  }
  clearTimeout(timer);
  if (!res.ok) throw new Error(`apify ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as any[];
}

async function apifyLeaderboard(limit: number): Promise<LeaderboardEntry[]> {
  const rows = await apifyRun(CONFIG.APIFY_LEADERBOARD_ACTOR, {
    period: CONFIG.KALSHI_LEADERBOARD_WINDOW,
    maxItems: limit,
  });
  return rows.slice(0, limit).map((r: any, i: number) => ({
    username: pick(r, ["username", "handle", "name", "display_name"], `trader_${i + 1}`),
    rank: Number(pick(r, ["rank", "position"], i + 1)),
    profitUsd: (() => {
      const p = pick(r, ["profit", "pnl", "profit_usd"]);
      return p == null ? null : Number(p);
    })(),
    volumeUsd: (() => {
      const v = pick(r, ["volume", "volume_usd"]);
      return v == null ? null : Number(v);
    })(),
    lastActiveMs: toMs(pick(r, ["last_active", "updated_at"])),
  }));
}

async function apifyPositions(username: string): Promise<TraderSnapshot> {
  const rows = await apifyRun(CONFIG.APIFY_PROFILE_ACTOR, { username, includePositions: true });
  // Profile scraper returns one profile object with a positions array.
  const profile = rows[0] || {};
  const posRows: any[] = pick(profile, ["openPositions", "positions", "open_positions"], []) || [];
  const positions = posRows.map(normalizePosition).filter(Boolean) as PublicPosition[];
  return { username, positions, fetchedMs: Date.now() };
}

// ═══════════════════════════════════════════════════════
//  Public API — dispatches on KALSHI_LEADERBOARD_SOURCE
// ═══════════════════════════════════════════════════════
export async function getLeaderboard(limit: number): Promise<LeaderboardEntry[]> {
  const source = CONFIG.KALSHI_LEADERBOARD_SOURCE;
  if (source === "manual") {
    // No ranking data — just wrap the configured usernames in rank order.
    return CONFIG.KALSHI_FOLLOW_USERS.slice(0, limit).map((username, i) => ({
      username,
      rank: i + 1,
      profitUsd: null,
      volumeUsd: null,
      lastActiveMs: null,
    }));
  }
  if (source === "apify") return apifyLeaderboard(limit);
  return nativeLeaderboard(limit);
}

export async function getTraderPositions(username: string): Promise<TraderSnapshot> {
  const source = CONFIG.KALSHI_LEADERBOARD_SOURCE;
  if (source === "apify") return apifyPositions(username);
  // native + manual both use the native profile endpoint
  return nativePositions(username);
}
