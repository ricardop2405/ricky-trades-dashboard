/**
 * RICKY TRADES — Kalshi SELL-Side Complement Scanner
 *
 * Finds risk-free SELL (short) opportunities on Kalshi where the bids you'd
 * collect by shorting sum to MORE than the $1.00 you owe at settlement.
 *
 *   collect = sum of YES bids you short
 *   settle  = $1.00 (exactly one YES resolves true)
 *   profit  = collect - $1.00   (locked, outcome-independent)
 *
 * Two flavors, both pure SELL:
 *
 *   1) BINARY COMPLEMENT  — within a single market: yes_bid + no_bid > 100¢.
 *      ⚠️ On Kalshi, YES and NO share ONE order book, so the matching engine
 *      keeps yes_bid + no_bid ≤ 100¢. This will essentially never fire and is
 *      included only as a sanity/stale-data tripwire. The real Kalshi edge is →
 *
 *   2) MULTI-OUTCOME OVERROUND — across the markets of one mutually-exclusive
 *      event (e.g. each candidate is its own YES/NO market). Exactly one YES
 *      settles true, so if Σ(yes_bid over the event's markets) > 100¢ you can
 *      short every YES leg and keep the overround regardless of who wins.
 *
 * ── NO API KEYS REQUIRED ────────────────────────────────────────────────
 * Scanning uses Kalshi's PUBLIC market-data endpoint. Keys (an RSA key pair)
 * and capital are only needed to EXECUTE the shorts — this script only detects.
 *
 * Optional env:
 *   MIN_SPREAD_CENTS    min profit/contract to report, in cents (default 1)
 *   SCAN_INTERVAL_MS    poll interval (default 15000)
 *   MAX_PAGES           market pages to pull per cycle (default 20, 1000/page)
 *   KALSHI_BASE         API base (default https://api.elections.kalshi.com/trade-api/v2)
 *   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY  optional — log hits to DB
 *
 * Run:  npx ts-node bot/kalshi-sell-scanner.ts
 */

const KALSHI_BASE =
  process.env.KALSHI_BASE || "https://api.elections.kalshi.com/trade-api/v2";
const MIN_SPREAD_CENTS = parseInt(process.env.MIN_SPREAD_CENTS || "1");
const SCAN_INTERVAL_MS = parseInt(process.env.SCAN_INTERVAL_MS || "15000");
const MAX_PAGES = parseInt(process.env.MAX_PAGES || "20");

const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

// Kalshi prices are integer cents (1–99). $1.00 = 100¢.
interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  title?: string;
  subtitle?: string;
  yes_sub_title?: string;
  status: string;
  yes_bid: number;
  yes_ask: number;
  no_bid: number;
  no_ask: number;
  liquidity?: number;
  volume?: number;
}

interface SellOpp {
  kind: "binary_complement" | "event_overround";
  id: string;
  label: string;
  legs: { ticker: string; side: "sell_yes" | "sell_no"; bid: number }[];
  creditCents: number; // total collected, in cents
  spreadCents: number; // creditCents - 100
}

// ── Pull all open markets (public, cursor-paginated, no auth) ─────────────
async function fetchOpenMarkets(): Promise<KalshiMarket[]> {
  const all: KalshiMarket[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ limit: "1000", status: "open" });
    if (cursor) params.set("cursor", cursor);

    let data: any;
    try {
      const r = await fetch(`${KALSHI_BASE}/markets?${params}`, {
        headers: { Accept: "application/json" },
      });
      if (!r.ok) {
        console.error(`[KALSHI] /markets HTTP ${r.status}`);
        break;
      }
      data = await r.json();
    } catch (err) {
      console.error("[KALSHI] fetch error:", err instanceof Error ? err.message : err);
      break;
    }

    const batch: KalshiMarket[] = data.markets || [];
    all.push(...batch);

    cursor = data.cursor || null;
    if (!cursor || batch.length === 0) break;
  }

  return all;
}

// ── Strategy 1: binary complement (tripwire — see header) ────────────────
function findBinaryComplements(markets: KalshiMarket[]): SellOpp[] {
  const opps: SellOpp[] = [];
  for (const m of markets) {
    const yesBid = m.yes_bid ?? 0;
    const noBid = m.no_bid ?? 0;
    if (yesBid <= 0 || noBid <= 0) continue;

    const creditCents = yesBid + noBid;
    const spreadCents = creditCents - 100;
    if (spreadCents >= MIN_SPREAD_CENTS) {
      opps.push({
        kind: "binary_complement",
        id: m.ticker,
        label: m.title || m.ticker,
        legs: [
          { ticker: m.ticker, side: "sell_yes", bid: yesBid },
          { ticker: m.ticker, side: "sell_no", bid: noBid },
        ],
        creditCents,
        spreadCents,
      });
    }
  }
  return opps;
}

// ── Strategy 2: multi-outcome event overround (the real Kalshi edge) ─────
// Group markets by event. If the event is a single binary (one market) skip —
// that's covered by strategy 1. For multi-market (mutually-exclusive) events,
// shorting every YES collects Σ(yes_bid); exactly one settles true → owe $1.
function findEventOverrounds(markets: KalshiMarket[]): SellOpp[] {
  const byEvent = new Map<string, KalshiMarket[]>();
  for (const m of markets) {
    if (!m.event_ticker) continue;
    const arr = byEvent.get(m.event_ticker) || [];
    arr.push(m);
    byEvent.set(m.event_ticker, arr);
  }

  const opps: SellOpp[] = [];
  for (const [event, group] of byEvent) {
    if (group.length < 2) continue; // binary handled by strategy 1

    // Need a sellable (bid > 0) YES on every leg, else you can't short the full set.
    if (group.some((m) => (m.yes_bid ?? 0) <= 0)) continue;

    const creditCents = group.reduce((sum, m) => sum + (m.yes_bid ?? 0), 0);
    const spreadCents = creditCents - 100;
    if (spreadCents >= MIN_SPREAD_CENTS) {
      opps.push({
        kind: "event_overround",
        id: event,
        label: group[0].title || event,
        legs: group.map((m) => ({
          ticker: m.ticker,
          side: "sell_yes" as const,
          bid: m.yes_bid,
        })),
        creditCents,
        spreadCents,
      });
    }
  }
  return opps;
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
    platform: "kalshi",
    market_question: o.label,
    market_id: o.id,
    yes_price: o.legs[0].bid / 100,
    no_price: o.legs.length > 1 ? o.legs[1].bid / 100 : 0,
    combined_price: o.creditCents / 100,
    spread: o.spreadCents / 100,
    strategy: o.kind === "event_overround" ? "sell_overround" : "sell_both",
    status: "detected",
  }));
  const { error } = await supabase.from("gnosis_arb_opportunities").insert(rows);
  if (error) console.error("[DB] insert error:", error.message);
}

// ── Scan cycle ───────────────────────────────────────────────────────────
let cycles = 0;
let totalHits = 0;

function fmt(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

async function runScan() {
  cycles++;
  const markets = await fetchOpenMarkets();

  const opps = [...findBinaryComplements(markets), ...findEventOverrounds(markets)].sort(
    (a, b) => b.spreadCents - a.spreadCents,
  );

  const ts = new Date().toISOString();
  if (opps.length === 0) {
    console.log(
      `[${ts}] cycle ${cycles} — scanned ${markets.length} markets, ` +
      `no sell opportunities (spread ≥ ${MIN_SPREAD_CENTS}¢)`,
    );
    return;
  }

  totalHits += opps.length;
  console.log(`\n[${ts}] cycle ${cycles} — scanned ${markets.length} markets → ${opps.length} SELL opportunit${opps.length === 1 ? "y" : "ies"}:`);
  for (const o of opps.slice(0, 15)) {
    const tag = o.kind === "event_overround" ? "OVERROUND" : "BINARY";
    console.log(
      `  [${tag}] short ${o.legs.length} leg(s) | collect ${fmt(o.creditCents)} → ` +
      `profit +${fmt(o.spreadCents)}/set (${o.spreadCents}¢) | ${o.label.slice(0, 60)}`,
    );
    if (o.kind === "event_overround") {
      for (const leg of o.legs.slice(0, 8)) {
        console.log(`        sell YES @ ${leg.bid}¢  ${leg.ticker}`);
      }
      if (o.legs.length > 8) console.log(`        …and ${o.legs.length - 8} more legs`);
    }
  }
  if (opps.length > 15) console.log(`  …and ${opps.length - 15} more`);

  await logToDb(opps);
}

// ── Main ─────────────────────────────────────────────────────────────────
async function main() {
  console.log("═══════════════════════════════════════════════════");
  console.log("  RICKY TRADES — Kalshi SELL-Side Scanner");
  console.log("═══════════════════════════════════════════════════");
  console.log(`  Base:        ${KALSHI_BASE}`);
  console.log(`  Rule:        collect (Σ YES bids) > $1.00 + ${MIN_SPREAD_CENTS}¢`);
  console.log(`  Interval:    ${SCAN_INTERVAL_MS / 1000}s`);
  console.log(`  Strategies:  binary complement (tripwire) + event overround`);
  console.log(`  Mode:        DETECT-ONLY — no API key or capital needed to scan`);
  console.log("═══════════════════════════════════════════════════\n");

  await initSupabase();

  await runScan();
  setInterval(() => {
    runScan().catch((e) => console.error("[SCAN] cycle error:", e));
  }, SCAN_INTERVAL_MS);

  setInterval(() => {
    console.log(`[HEARTBEAT] cycles=${cycles} total_hits=${totalHits}`);
  }, 60_000);
}

main().catch(console.error);
