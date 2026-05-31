/**
 * RICKY TRADES — Gemini Predictions SELL-Side Complement Scanner
 *
 * Finds risk-free SELL (short) opportunities on Gemini Predictions where the
 * YES bid + NO bid sum to MORE than $1.00:
 *
 *   credit = yesBid + noBid       (collected now by shorting both sides)
 *   settle = $1.00                (one side resolves true → you owe $1)
 *   profit = credit - $1.00       (locked, outcome-independent)
 *
 * Why Gemini and not Kalshi for this: on Kalshi YES/NO share ONE order book,
 * so yes_bid + no_bid can never exceed $1 (the matching engine forbids a
 * crossed book). This single-market sell-both only exists on venues where YES
 * and NO have SEPARATE books and can drift apart. Whether Gemini is such a
 * venue is exactly what running this answers empirically.
 *
 * ── NO API KEY NEEDED TO SCAN ───────────────────────────────────────────
 * Gemini Predictions exposes PUBLIC market-data endpoints. An account-scoped
 * key is only required to PLACE orders. This script is detect-only.
 *
 * ┌─ ⚠️  ONE-MINUTE SETUP: confirm the endpoint + fields ───────────────────┐
 * │ I could not reach Gemini's API/docs from my build environment, so the   │
 * │ URLs below are best-guess defaults. Confirm them once:                  │
 * │   1. Open https://www.gemini.com/predictions?status=active              │
 * │   2. DevTools → Network → reload → find the request that returns the     │
 * │      list of markets (JSON).                                            │
 * │   3. Copy its URL into GEMINI_MARKETS_URL. If YES/NO bids live in a      │
 * │      separate order-book call, set GEMINI_BOOK_URL_TEMPLATE too.         │
 * │ The script prints a LOUD diagnostic (not silence) if the shape doesn't   │
 * │ match, so you'll know immediately what to adjust.                       │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * Optional env:
 *   GEMINI_MARKETS_URL          public markets-list URL (see setup above)
 *   GEMINI_BOOK_URL_TEMPLATE    per-instrument book URL with {symbol} placeholder
 *                               (only if the markets list lacks bid/ask)
 *   MIN_SPREAD                  min profit/contract in dollars (default 0.01)
 *   SCAN_INTERVAL_MS            poll interval (default 15000)
 *   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY  optional — log hits to DB
 *
 * Run:  npx ts-node bot/gemini-sell-scanner.ts
 */

const GEMINI_MARKETS_URL =
  process.env.GEMINI_MARKETS_URL ||
  // Best-guess default — VERIFY against the Network tab (see setup block).
  "https://api.gemini.com/v1/predictionmarkets/markets?status=active";

// Only used if the markets list does not already carry yes/no bid+ask.
const GEMINI_BOOK_URL_TEMPLATE =
  process.env.GEMINI_BOOK_URL_TEMPLATE ||
  "https://api.gemini.com/v1/predictionmarkets/book/{symbol}";

const MIN_SPREAD = parseFloat(process.env.MIN_SPREAD || "0.01");
const SCAN_INTERVAL_MS = parseInt(process.env.SCAN_INTERVAL_MS || "15000");

const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

interface NormalizedMarket {
  marketId: string;
  title: string;
  yesBid: number; // dollars
  noBid: number; // dollars
}

interface SellOpp {
  marketId: string;
  title: string;
  yesBid: number;
  noBid: number;
  credit: number;
  spread: number;
}

// ── Defensive helpers ────────────────────────────────────────────────────
// Gemini may report prices in dollars ("0.42") or cents (42). Normalize to $.
function toDollars(v: any): number {
  const n = typeof v === "string" ? parseFloat(v) : Number(v);
  if (!isFinite(n) || n <= 0) return 0;
  return n > 1.5 ? n / 100 : n; // > $1.50 for a single share ⇒ it was cents
}

// Pull the first present field from a list of candidate names (handles the
// uncertainty in Gemini's exact schema without hard-coding one guess).
function pick(obj: any, names: string[]): any {
  for (const n of names) {
    if (obj == null) return undefined;
    if (obj[n] !== undefined && obj[n] !== null) return obj[n];
  }
  return undefined;
}

function bestBid(book: any): number {
  // Order book shape: { bids: [{ price, amount }], ... } — take the top bid.
  const bids = pick(book, ["bids", "buy", "yes", "no"]);
  if (Array.isArray(bids) && bids.length) {
    return toDollars(pick(bids[0], ["price", "px", "0"]) ?? bids[0]);
  }
  return 0;
}

// ── Adapter: fetch markets and normalize to {yesBid, noBid} ──────────────
let warnedShape = false;
async function fetchGeminiMarkets(): Promise<NormalizedMarket[]> {
  let data: any;
  try {
    const r = await fetch(GEMINI_MARKETS_URL, { headers: { Accept: "application/json" } });
    if (!r.ok) {
      console.error(
        `[GEMINI] markets HTTP ${r.status} from ${GEMINI_MARKETS_URL}\n` +
        `         → set GEMINI_MARKETS_URL to the real endpoint (see setup block).`,
      );
      return [];
    }
    data = await r.json();
  } catch (err) {
    console.error(`[GEMINI] fetch error from ${GEMINI_MARKETS_URL}:`, err instanceof Error ? err.message : err);
    return [];
  }

  const list: any[] = Array.isArray(data)
    ? data
    : pick(data, ["markets", "data", "results", "contracts"]) || [];

  if (!Array.isArray(list) || list.length === 0) {
    if (!warnedShape) {
      warnedShape = true;
      console.error(
        "[GEMINI] Got a response but found no market array. Top-level keys: " +
        `${Object.keys(data || {}).join(", ") || "(none)"}\n` +
        "         → the JSON shape differs from the default guess; share one\n" +
        "           sample object and I'll lock the field mapping.",
      );
    }
    return [];
  }

  const markets: NormalizedMarket[] = [];
  for (const m of list) {
    const marketId = String(pick(m, ["instrumentSymbol", "symbol", "marketId", "id", "ticker"]) ?? "");
    const title = String(pick(m, ["title", "name", "question", "description"]) ?? marketId);

    // Case A: the listing already carries yes/no bids (preferred — 1 request).
    let yesBid = toDollars(pick(m, ["yesBid", "yes_bid", "yesBidPrice", "bidYes"]));
    let noBid = toDollars(pick(m, ["noBid", "no_bid", "noBidPrice", "bidNo"]));

    // Case B: listing only has per-side instrument symbols → fetch each book.
    if ((yesBid <= 0 || noBid <= 0) && process.env.GEMINI_BOOK_URL_TEMPLATE !== "") {
      const yesSym = pick(m, ["yesSymbol", "yesInstrument", "yes_instrument_symbol", "yesInstrumentSymbol"]);
      const noSym = pick(m, ["noSymbol", "noInstrument", "no_instrument_symbol", "noInstrumentSymbol"]);
      if (yesSym && noSym) {
        const [yb, nb] = await Promise.all([fetchBook(yesSym), fetchBook(noSym)]);
        if (yesBid <= 0) yesBid = yb;
        if (noBid <= 0) noBid = nb;
      }
    }

    if (marketId && yesBid > 0 && noBid > 0) {
      markets.push({ marketId, title, yesBid, noBid });
    }
  }
  return markets;
}

async function fetchBook(symbol: string): Promise<number> {
  const url = GEMINI_BOOK_URL_TEMPLATE.replace("{symbol}", encodeURIComponent(String(symbol)));
  try {
    const r = await fetch(url, { headers: { Accept: "application/json" } });
    if (!r.ok) return 0;
    return bestBid(await r.json());
  } catch {
    return 0;
  }
}

// ── Detection (venue-agnostic): sell-both when bids sum > $1 ──────────────
function findSellBoth(markets: NormalizedMarket[]): SellOpp[] {
  const opps: SellOpp[] = [];
  for (const m of markets) {
    const credit = m.yesBid + m.noBid;
    const spread = credit - 1;
    if (spread > MIN_SPREAD) {
      opps.push({ marketId: m.marketId, title: m.title, yesBid: m.yesBid, noBid: m.noBid, credit, spread });
    }
  }
  return opps.sort((a, b) => b.spread - a.spread);
}

// ── Optional DB logging ──────────────────────────────────────────────────
let supabase: any = null;
async function initSupabase() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  const { createClient } = await import("@supabase/supabase-js");
  supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
  console.log("[DB] Supabase logging enabled");
}
async function logToDb(opps: SellOpp[]) {
  if (!supabase || opps.length === 0) return;
  const rows = opps.map((o) => ({
    platform: "gemini",
    market_question: o.title,
    market_id: o.marketId,
    yes_price: o.yesBid,
    no_price: o.noBid,
    combined_price: o.credit,
    spread: o.spread,
    strategy: "sell_both",
    status: "detected",
  }));
  const { error } = await supabase.from("gnosis_arb_opportunities").insert(rows);
  if (error) console.error("[DB] insert error:", error.message);
}

// ── Scan loop ────────────────────────────────────────────────────────────
let cycles = 0;
let totalHits = 0;

async function runScan() {
  cycles++;
  const markets = await fetchGeminiMarkets();
  const opps = findSellBoth(markets);

  const ts = new Date().toISOString();
  if (opps.length === 0) {
    console.log(`[${ts}] cycle ${cycles} — scanned ${markets.length} priced markets, no sell-both (spread > $${MIN_SPREAD.toFixed(2)})`);
    return;
  }

  totalHits += opps.length;
  console.log(`\n[${ts}] cycle ${cycles} — ${opps.length} SELL-BOTH opportunit${opps.length === 1 ? "y" : "ies"}:`);
  for (const o of opps.slice(0, 15)) {
    console.log(
      `  short YES @ $${o.yesBid.toFixed(2)} + short NO @ $${o.noBid.toFixed(2)} = $${o.credit.toFixed(4)} ` +
      `→ profit +$${o.spread.toFixed(4)}/contract (${(o.spread * 100).toFixed(2)}%) | ${o.title.slice(0, 60)}`,
    );
  }
  if (opps.length > 15) console.log(`  …and ${opps.length - 15} more`);

  await logToDb(opps);
}

async function main() {
  console.log("═══════════════════════════════════════════════════");
  console.log("  RICKY TRADES — Gemini Predictions SELL Scanner");
  console.log("═══════════════════════════════════════════════════");
  console.log(`  Markets URL: ${GEMINI_MARKETS_URL}`);
  console.log(`  Rule:        yesBid + noBid > $1.00 + $${MIN_SPREAD.toFixed(2)}`);
  console.log(`  Interval:    ${SCAN_INTERVAL_MS / 1000}s`);
  console.log(`  Mode:        DETECT-ONLY — no API key needed to scan`);
  console.log("═══════════════════════════════════════════════════\n");

  await initSupabase();
  await runScan();
  setInterval(() => runScan().catch((e) => console.error("[SCAN] cycle error:", e)), SCAN_INTERVAL_MS);
  setInterval(() => console.log(`[HEARTBEAT] cycles=${cycles} total_hits=${totalHits}`), 60_000);
}

main().catch(console.error);
