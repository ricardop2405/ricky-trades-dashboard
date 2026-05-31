import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const DFLOW_API = "https://dev-prediction-markets-api.dflow.net";
const JUP_API = "https://api.jup.ag/prediction/v1";

// Simple keyword extraction for fuzzy matching
function extractKeywords(question: string): string[] {
  const stopWords = new Set([
    "will", "the", "a", "an", "in", "on", "at", "to", "for", "of", "is",
    "be", "by", "it", "or", "and", "this", "that", "with", "from", "as",
    "are", "was", "were", "been", "has", "have", "had", "do", "does",
    "did", "but", "not", "what", "which", "who", "whom", "how", "when",
    "where", "why", "before", "after", "during", "than", "more", "most",
    "any", "each", "every", "all", "both", "few", "some", "such", "no",
    "yes", "if", "then", "so", "up", "out", "about", "into", "over",
  ]);
  return question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w));
}

function matchScore(qA: string, qB: string): number {
  const kwA = extractKeywords(qA);
  const kwB = new Set(extractKeywords(qB));
  if (kwA.length === 0 || kwB.size === 0) return 0;
  const overlap = kwA.filter((w) => kwB.has(w)).length;
  return overlap / Math.max(kwA.length, kwB.size);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const jupApiKey = Deno.env.get("JUP_PREDICT_API_KEY") || "";
    const supabase = createClient(supabaseUrl, supabaseKey);

    // ── 1. Fetch DFlow markets: active general + 15-min crypto via events ──
    let dflowMarkets: any[] = [];
    try {
      // 1a. Active general markets
      let cursor: string | null = null;
      for (let p = 0; p < 5; p++) {
        const params = new URLSearchParams({ limit: "100", status: "active" });
        if (cursor) params.set("cursor", cursor);
        const r = await fetch(`${DFLOW_API}/api/v1/markets?${params}`);
        if (!r.ok) break;
        const d = await r.json();
        const batch = d.markets || d.data || (Array.isArray(d) ? d : []);
        dflowMarkets.push(...batch);
        cursor = d.cursor || d.next_cursor;
        if (!cursor || batch.length < 100) break;
      }

      // 1b. Dynamically discover ALL short-window crypto event tickers
      // Do NOT hardcode series — they are auto-created and transient
      const cryptoEvents = new Set<string>();
      const discoveredSeries = new Set<string>();
      let evtCursor: string | null = null;
      for (let p = 0; p < 10; p++) {
        // IMPORTANT: Do NOT pass isInitialized — 15-min markets may not
        // have trades yet in current window and would be filtered out
        const params = new URLSearchParams({ limit: "100" });
        if (evtCursor) params.set("cursor", evtCursor);
        const r = await fetch(`${DFLOW_API}/api/v1/events?${params}`);
        if (!r.ok) break;
        const d = await r.json();
        for (const e of (d.events || [])) {
          const st = (e.seriesTicker || "").toUpperCase();
          if (st.includes("15M") || st.includes("5M") || st.includes("MIN")) {
            cryptoEvents.add(e.ticker);
            discoveredSeries.add(st);
          }
        }
        evtCursor = d.cursor;
        if (!evtCursor || (d.events || []).length < 100) break;
      }
      console.log(`DFlow discovered series: ${[...discoveredSeries].join(", ") || "none"}`);

      // 1c. Fetch 15-min markets (they live at high cursor offsets)
      if (cryptoEvents.size > 0) {
        let mkCursor = "28000";
        for (let p = 0; p < 30; p++) {
          const r = await fetch(`${DFLOW_API}/api/v1/markets?limit=100&cursor=${mkCursor}`);
          if (!r.ok) break;
          const d = await r.json();
          const batch = d.markets || d.data || (Array.isArray(d) ? d : []);
          if (!batch.length) break;
          for (const m of batch) { if (cryptoEvents.has(m.eventTicker)) dflowMarkets.push(m); }
          mkCursor = d.cursor;
          if (!mkCursor) break;
        }
      }
      console.log(`DFlow: ${dflowMarkets.length} markets (${[...new Set(dflowMarkets.filter((m: any) => /15M|5M|MIN/i.test(m.eventTicker||'')).map((m: any) => m.eventTicker))].length} short-window crypto)`);
    } catch (e) {
      console.error("DFlow fetch error:", e);
    }

    // DFlow API returns yesBid/yesAsk/noBid/noAsk (not yes_price/no_price)
    const dflowUpserts = dflowMarkets
      .filter((m: any) => m.ticker && (m.yesBid != null || m.yesAsk != null))
      .map((m: any) => ({
        platform: "dflow",
        external_id: m.ticker,
        question: m.title || m.ticker,
        yes_price: m.yesAsk ?? m.yesBid ?? 0,
        no_price: m.noAsk ?? m.noBid ?? 0,
        yes_bid: m.yesBid ?? 0,
        no_bid: m.noBid ?? 0,
        volume: m.volume || 0,
        end_date: m.expirationTime ? new Date(m.expirationTime * 1000).toISOString() : null,
        category: m.seriesTicker || m.eventTicker || null,
        url: null,
        last_synced_at: new Date().toISOString(),
      }));

    // ── 2. Fetch Jupiter Predict markets ─────────────────────
    let jupMarkets: any[] = [];
    try {
      const jupHeaders: Record<string, string> = {};
      if (jupApiKey) jupHeaders["x-api-key"] = jupApiKey;

      const jupRes = await fetch(
        `${JUP_API}/events?includeMarkets=true&limit=200`,
        { headers: jupHeaders }
      );
      if (jupRes.ok) {
        const jupData = await jupRes.json();
        const events = Array.isArray(jupData) ? jupData : jupData.events || [];
        for (const event of events) {
          if (event.markets) {
            for (const m of event.markets) {
              jupMarkets.push({
                ...m,
                eventTitle: event.title,
              });
            }
          }
        }
      }
    } catch (e) {
      console.error("Jupiter Predict fetch error:", e);
    }

    const jupUpserts = jupMarkets
      .filter((m: any) => m.marketId && m.status === "open")
      .map((m: any) => ({
        platform: "jupiter_predict",
        external_id: m.marketId,
        question: m.eventTitle || m.metadata?.title || m.marketId,
        yes_price: (m.pricing?.buyYesPriceUsd || 0) / 1_000_000,
        no_price: (m.pricing?.buyNoPriceUsd || 0) / 1_000_000,
        yes_bid: (m.pricing?.sellYesPriceUsd || 0) / 1_000_000,
        no_bid: (m.pricing?.sellNoPriceUsd || 0) / 1_000_000,
        volume: 0,
        end_date: m.closeTime ? new Date(m.closeTime * 1000).toISOString() : null,
        category: m.category || null,
        url: null,
        last_synced_at: new Date().toISOString(),
      }))
      .filter((m: any) => m.yes_price > 0 || m.no_price > 0);

    // ── 3. Upsert all markets ────────────────────────────────
    const allUpserts = [...dflowUpserts, ...jupUpserts];
    if (allUpserts.length > 0) {
      const { error: upsertErr } = await supabase
        .from("prediction_markets")
        .upsert(allUpserts, { onConflict: "platform,external_id" });
      if (upsertErr) throw new Error(`Upsert error: ${upsertErr.message}`);
    }

    // ── 4. Load all markets for arb detection ────────────────
    const { data: allMarkets, error: fetchErr } = await supabase
      .from("prediction_markets")
      .select("*")
      .in("platform", ["dflow", "jupiter_predict"]);
    if (fetchErr) throw new Error(`Fetch error: ${fetchErr.message}`);

    const dfMkts = (allMarkets || []).filter((m) => m.platform === "dflow");
    const jpMkts = (allMarkets || []).filter((m) => m.platform === "jupiter_predict");

    const opportunities: any[] = [];
    const MATCH_THRESHOLD = 0.4;
    const MIN_CROSS_SPREAD = 0.02;

    // ── 5. Cross-platform arb (DFlow vs Jupiter Predict) ─────
    for (const df of dfMkts) {
      let bestMatch: any = null;
      let bestScore = 0;

      for (const jp of jpMkts) {
        const score = matchScore(df.question, jp.question);
        if (score > bestScore && score >= MATCH_THRESHOLD) {
          bestScore = score;
          bestMatch = jp;
        }
      }

      if (!bestMatch) continue;

      // Case 1: Buy YES on DFlow + NO on Jupiter
      const spread1 = 1 - (Number(df.yes_price) + Number(bestMatch.no_price));
      if (spread1 > MIN_CROSS_SPREAD) {
        opportunities.push({
          market_a_id: df.id,
          market_b_id: bestMatch.id,
          side_a: "yes",
          side_b: "no",
          price_a: Number(df.yes_price),
          price_b: Number(bestMatch.no_price),
          spread: spread1,
          status: "open",
        });
      }

      // Case 2: Buy NO on DFlow + YES on Jupiter
      const spread2 = 1 - (Number(df.no_price) + Number(bestMatch.yes_price));
      if (spread2 > MIN_CROSS_SPREAD) {
        opportunities.push({
          market_a_id: df.id,
          market_b_id: bestMatch.id,
          side_a: "no",
          side_b: "yes",
          price_a: Number(df.no_price),
          price_b: Number(bestMatch.yes_price),
          spread: spread2,
          status: "open",
        });
      }
    }

    // ── 5b. Yes/No complement arb (same market, single venue) ─
    // A binary market's YES + NO must redeem to exactly $1 at resolution.
    // When the live book mispriices that identity there is a risk-free spread:
    //   • BUY BOTH  — asks sum to < $1 (yes_price + no_price), redeem for $1
    //   • SELL BOTH — bids sum to > $1 (yes_bid + no_bid), collect now, pay $1
    // Both legs settle against the same market, so market_a_id === market_b_id.
    const MIN_COMPLEMENT_SPREAD = 0.01;
    let complementCount = 0;
    for (const m of allMarkets || []) {
      const yesAsk = Number(m.yes_price);
      const noAsk = Number(m.no_price);
      const yesBid = Number(m.yes_bid ?? 0);
      const noBid = Number(m.no_bid ?? 0);

      // BUY BOTH
      if (yesAsk > 0 && noAsk > 0) {
        const spread = 1 - (yesAsk + noAsk);
        if (spread > MIN_COMPLEMENT_SPREAD) {
          opportunities.push({
            market_a_id: m.id,
            market_b_id: m.id,
            side_a: "yes",
            side_b: "no",
            price_a: yesAsk,
            price_b: noAsk,
            spread,
            status: "open",
          });
          complementCount++;
        }
      }

      // SELL BOTH
      if (yesBid > 0 && noBid > 0) {
        const spread = yesBid + noBid - 1;
        if (spread > MIN_COMPLEMENT_SPREAD) {
          opportunities.push({
            market_a_id: m.id,
            market_b_id: m.id,
            side_a: "sell_yes",
            side_b: "sell_no",
            price_a: yesBid,
            price_b: noBid,
            spread,
            status: "open",
          });
          complementCount++;
        }
      }
    }

    // ── 6. Expire old opportunities ──────────────────────────
    await supabase
      .from("arb_opportunities")
      .update({ status: "expired", expired_at: new Date().toISOString() })
      .eq("status", "open")
      .lt("detected_at", new Date(Date.now() - 5 * 60 * 1000).toISOString());

    if (opportunities.length > 0) {
      const { error: insertErr } = await supabase
        .from("arb_opportunities")
        .insert(opportunities);
      if (insertErr) throw new Error(`Insert arb error: ${insertErr.message}`);
    }

    return new Response(
      JSON.stringify({
        dflow_synced: dflowUpserts.length,
        jupiter_synced: jupUpserts.length,
        opportunities_found: opportunities.length,
        cross_platform_opps: opportunities.length - complementCount,
        complement_opps: complementCount,
        total_markets_scanned: (allMarkets?.length ?? 0),
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      }
    );
  } catch (error: unknown) {
    console.error("Scanner error:", error);
    const msg = error instanceof Error ? error.message : "Unknown error";
    return new Response(JSON.stringify({ error: msg }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});