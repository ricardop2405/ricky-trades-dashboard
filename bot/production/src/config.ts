import "dotenv/config";

// ── Only Limitless (Base Chain) env vars required ───────
const required = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
];

for (const key of required) {
  if (!process.env[key]) {
    console.error(`[FATAL] Missing required env var: ${key}`);
    process.exit(1);
  }
}

export const CONFIG = {
  // ── Supabase ──────────────────────────────────────────
  SUPABASE_URL: process.env.SUPABASE_URL!,
  SUPABASE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY!,

  // ── Solana / Jupiter Predict ──────────────────────────
  PRIVATE_KEY: process.env.SOLANA_PRIVATE_KEY || process.env.PRIVATE_KEY || "",
  HELIUS_HTTP: process.env.HELIUS_HTTP || process.env.HELIUS_RPC || "https://api.mainnet-beta.solana.com",
  HELIUS_WS:
    process.env.HELIUS_WS ||
    (process.env.HELIUS_HTTP
      ? process.env.HELIUS_HTTP.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://")
      : process.env.HELIUS_RPC
        ? process.env.HELIUS_RPC.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://")
        : "wss://api.mainnet-beta.solana.com"),
  JUP_PREDICT_API: process.env.JUP_PREDICT_API || "https://prediction-market-api.jup.ag/api/v1",
  JUP_PREDICT_API_KEY: process.env.JUP_PREDICT_API_KEY || "",
  JUP_USD_MINT: process.env.JUP_USD_MINT || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC

  // ── Jupiter Paid API ─────────────────────────────────
  JUPITER_API_KEY: process.env.JUPITER_API_KEY || "",

  // ── Arb Settings ──────────────────────────────────────
  ARB_AMOUNT: parseFloat(process.env.ARB_AMOUNT || "5"),
  MIN_SPREAD: parseFloat(process.env.MIN_SPREAD || "0.005"),
  SCAN_INTERVAL: parseInt(process.env.SCAN_INTERVAL || "2000"),
  SOL_PRICE_USD: parseFloat(process.env.SOL_PRICE_USD || "150"),

  // ── MEV / Jito Atomic Arb ─────────────────────────────
  MEV_DRY_RUN: process.env.MEV_DRY_RUN !== "false", // default true
  MEV_ENTRY_USDC: parseInt(process.env.MEV_ENTRY_USDC || "50000000"), // 50 USDC in raw (6 decimals)
  WHALE_THRESHOLD: parseFloat(process.env.WHALE_THRESHOLD || "5000"),
  JITO_TIP: parseInt(process.env.JITO_TIP || "25000"), // lamports (~$0.00375 at $150 SOL)
  MIN_PROFIT: parseFloat(process.env.MIN_PROFIT || "0.05"), // USD — align with the atomic profit safety guardrail
  JITO_BLOCK_ENGINE_URL: process.env.JITO_BLOCK_ENGINE_URL || "https://mainnet.block-engine.jito.wtf",
  MAX_PENDING_SIGNATURES: parseInt(process.env.MAX_PENDING_SIGNATURES || "200"),
  PARSED_TX_MIN_INTERVAL_MS: parseInt(process.env.PARSED_TX_MIN_INTERVAL_MS || "250"),
  MAX_GET_TX_RETRIES: parseInt(process.env.MAX_GET_TX_RETRIES || "3"),
  RATE_LIMIT_BACKOFF_MS: parseInt(process.env.RATE_LIMIT_BACKOFF_MS || "2000"),

  // ── Pump.fun Migration Sniper ───────────────────────────
  MIGRATION_ENTRY_USDC: parseInt(process.env.MIGRATION_ENTRY_USDC || "10000000"), // $10 USDC — conservative start
  MIGRATION_SELL_DELAY_MS: parseInt(process.env.MIGRATION_SELL_DELAY_MS || "2000"), // wait for Jupiter indexing
  MIGRATION_MAX_SLIPPAGE_BPS: parseInt(process.env.MIGRATION_MAX_SLIPPAGE_BPS || "500"), // 5% — new pools are volatile
  MIGRATION_JITO_TIP: parseInt(process.env.MIGRATION_JITO_TIP || "50000"), // 50k lamports — aggressive tip for slot priority
  MIGRATION_COOLDOWN_MS: parseInt(process.env.MIGRATION_COOLDOWN_MS || "5000"), // 5s between snipes

  // ── Continuous Scanner ─────────────────────────────────
  SCANNER_ENABLED: process.env.SCANNER_ENABLED !== "false", // default true
  SCANNER_INTERVAL_MS: parseInt(process.env.SCANNER_INTERVAL_MS || "1500"),
  SCANNER_BATCH_SIZE: parseInt(process.env.SCANNER_BATCH_SIZE || "8"), // pairs per batch
  SCANNER_ENTRY_USDC: parseInt(process.env.SCANNER_ENTRY_USDC || "50000000"), // 50 USDC
  SCANNER_MIN_PROFIT: parseFloat(process.env.SCANNER_MIN_PROFIT || "0.01"),
  SCANNER_RATE_LIMIT_COOLDOWN_MS: parseInt(process.env.SCANNER_RATE_LIMIT_COOLDOWN_MS || "20000"),
  SCANNER_PENDING_COOLDOWN_MS: parseInt(process.env.SCANNER_PENDING_COOLDOWN_MS || "15000"),
  SCANNER_SWAP_RETRY_BASE_MS: parseInt(process.env.SCANNER_SWAP_RETRY_BASE_MS || "1000"),
  SCANNER_SWAP_MAX_ATTEMPTS: parseInt(process.env.SCANNER_SWAP_MAX_ATTEMPTS || "4"),

  // ── Limitless (Base Chain) ────────────────────────────
  LIMITLESS_OWNER_ID: Number(process.env.LIMITLESS_OWNER_ID || 0),
  LIMITLESS_API: process.env.LIMITLESS_API || "https://api.limitless.exchange",
  LIMITLESS_API_KEY: process.env.LIMITLESS_API_KEY || "",
  BASE_RPC_URL: process.env.BASE_RPC_URL || "https://mainnet.base.org",
  BASE_PRIVATE_KEY: process.env.BASE_PRIVATE_KEY || "",
  LIMITLESS_MIN_SPREAD: parseFloat(process.env.LIMITLESS_MIN_SPREAD || "0.015"),
  LIMITLESS_TRADE_SIZE_USD: parseFloat(process.env.LIMITLESS_TRADE_SIZE_USD || "5"),
  LIMITLESS_SCAN_INTERVAL_MS: parseInt(process.env.LIMITLESS_SCAN_INTERVAL_MS || "8000"),

  // Gnosis CTF on Base
  CTF_ADDRESS: process.env.CTF_ADDRESS || "0x7fFa3c445876EAC20215D109e42413e6a0b0D842",
  LIMITLESS_USDC: process.env.LIMITLESS_USDC || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",

  // ── Gnosis Chain (Omen + Azuro) ──────────────────────
  GRAPH_API_KEY: process.env.GRAPH_API_KEY || "",
  GNOSIS_OMEN_SUBGRAPH_URL:
    process.env.GNOSIS_OMEN_SUBGRAPH_URL ||
    (process.env.GRAPH_API_KEY
      ? `https://gateway.thegraph.com/api/${process.env.GRAPH_API_KEY}/subgraphs/id/9fUVQpFwzpdWS9bq5WkAnmKbNNcoBwatMR4yZq81pbbz`
      : ""),
  GNOSIS_PRIVATE_KEY: process.env.GNOSIS_PRIVATE_KEY || process.env.BASE_PRIVATE_KEY || "",
  GNOSIS_RPC_URL: process.env.GNOSIS_RPC_URL || "https://rpc.gnosischain.com",
  GNOSIS_MIN_SPREAD: parseFloat(process.env.GNOSIS_MIN_SPREAD || "0.01"),
  GNOSIS_TRADE_SIZE_USD: parseFloat(process.env.GNOSIS_TRADE_SIZE_USD || "10"),
  GNOSIS_SCAN_INTERVAL_MS: parseInt(process.env.GNOSIS_SCAN_INTERVAL_MS || "5000"),
  GNOSIS_DRY_RUN: process.env.GNOSIS_DRY_RUN !== "false",

  // ── Drift BET ↔ Jupiter Cross-Arb ─────────────────────
  DRIFT_SCAN_INTERVAL_MS: parseInt(process.env.DRIFT_SCAN_INTERVAL_MS || "3000"),
  DRIFT_MIN_SPREAD: parseFloat(process.env.DRIFT_MIN_SPREAD || "0.015"),
  DRIFT_TRADE_SIZE_USD: parseFloat(process.env.DRIFT_TRADE_SIZE_USD || "5"),
  DRIFT_DRY_RUN: process.env.DRIFT_DRY_RUN !== "false",
  DRIFT_GATEWAY_URL: process.env.DRIFT_GATEWAY_URL || "",

  // ── Kalshi Copy-Trading Bot ───────────────────────────
  // Official Trade API (auth via RSA request signing)
  KALSHI_API_BASE: process.env.KALSHI_API_BASE || "https://api.elections.kalshi.com/trade-api/v2",
  KALSHI_API_KEY_ID: process.env.KALSHI_API_KEY_ID || "",
  KALSHI_API_PRIVATE_KEY: process.env.KALSHI_API_PRIVATE_KEY || "", // PEM string (\n-escaped ok)
  KALSHI_API_PRIVATE_KEY_PATH: process.env.KALSHI_API_PRIVATE_KEY_PATH || "", // or a path to the .pem

  // Leaderboard / public-positions source (undocumented social layer)
  //   "native" | "apify" | "manual"
  KALSHI_LEADERBOARD_SOURCE: (process.env.KALSHI_LEADERBOARD_SOURCE || "native") as "native" | "apify" | "manual",
  KALSHI_SOCIAL_BASE: process.env.KALSHI_SOCIAL_BASE || "https://api.elections.kalshi.com",
  KALSHI_LEADERBOARD_PATH: process.env.KALSHI_LEADERBOARD_PATH || "/v1/social/leaderboard",
  KALSHI_POSITIONS_PATH: process.env.KALSHI_POSITIONS_PATH || "/v1/social/users/{username}/positions",
  KALSHI_LEADERBOARD_WINDOW: process.env.KALSHI_LEADERBOARD_WINDOW || "weekly", // daily | weekly | monthly | all_time
  KALSHI_FOLLOW_USERS: (process.env.KALSHI_FOLLOW_USERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  // Apify fallback source
  APIFY_TOKEN: process.env.APIFY_TOKEN || "",
  APIFY_LEADERBOARD_ACTOR: process.env.APIFY_LEADERBOARD_ACTOR || "saswave~kalshi-leaderboard-scraper",
  APIFY_PROFILE_ACTOR: process.env.APIFY_PROFILE_ACTOR || "saswave~kalshi-profile-scraper",

  // Selection + activity filter
  KALSHI_TOP_N: parseInt(process.env.KALSHI_TOP_N || "10"),
  KALSHI_ACTIVE_WITHIN_HRS: parseFloat(process.env.KALSHI_ACTIVE_WITHIN_HRS || "48"),

  // Copy behavior
  KALSHI_COPY_LIVE: process.env.KALSHI_COPY_LIVE === "true", // default false → SHADOW/paper
  KALSHI_COPY_EXITS: process.env.KALSHI_COPY_EXITS !== "false", // mirror closes by default
  KALSHI_FIXED_USD: parseFloat(process.env.KALSHI_FIXED_USD || "25"), // fixed $ per copied entry
  KALSHI_MAX_SLIPPAGE_CENTS: parseInt(process.env.KALSHI_MAX_SLIPPAGE_CENTS || "3"),
  KALSHI_DAILY_MAX_USD: parseFloat(process.env.KALSHI_DAILY_MAX_USD || "200"),
  KALSHI_POLL_INTERVAL_MS: parseInt(process.env.KALSHI_POLL_INTERVAL_MS || "20000"),
  KALSHI_SOCIAL_THROTTLE_MS: parseInt(process.env.KALSHI_SOCIAL_THROTTLE_MS || "800"),
} as const;
