/**
 * RICKY TRADES — Kalshi Trade API Client
 *
 * Thin wrapper over Kalshi's official Trade API v2.
 *   - Market data (markets, orderbook, public anonymous trades)
 *   - Portfolio (balance, positions)
 *   - Order placement (limit / market)
 *
 * Auth uses Kalshi's RSA request signing (2026 API):
 *   You are issued an API Key ID (UUID) + an RSA private key (PEM).
 *   Each private request signs `timestampMs + METHOD + path` with
 *   RSA-PSS / SHA-256 and sends three headers:
 *     KALSHI-ACCESS-KEY, KALSHI-ACCESS-SIGNATURE, KALSHI-ACCESS-TIMESTAMP
 *
 * Public market-data endpoints need no auth.
 *
 * Docs: https://docs.kalshi.com
 */

import * as crypto from "crypto";
import * as fs from "fs";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { CONFIG } from "./config";
import { sleep } from "./utils";

// ── Optional outbound proxy (Kalshi is US-only; route through a US proxy
//    if you run the bot elsewhere) ─────────────────────────────────────
const PROXY_URL =
  process.env.KALSHI_PROXY_URL ||
  process.env.PROXY_URL ||
  process.env.HTTPS_PROXY ||
  process.env.ALL_PROXY ||
  "";
let proxyAgent: any = null;
if (PROXY_URL && !PROXY_URL.includes("your-proxy") && !PROXY_URL.includes("placeholder")) {
  proxyAgent = PROXY_URL.startsWith("socks")
    ? new SocksProxyAgent(PROXY_URL)
    : new HttpsProxyAgent(PROXY_URL);
}

// ── Types ───────────────────────────────────────────────
export interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  title: string;
  status: string;
  yes_bid: number; // cents
  yes_ask: number; // cents
  no_bid: number; // cents
  no_ask: number; // cents
  last_price: number; // cents
  volume: number;
  open_interest: number;
  category?: string;
  close_time?: string;
}

export interface KalshiPosition {
  ticker: string;
  position: number; // signed count of contracts held (yes>0, no<0 in some encodings)
  market_exposure: number; // cents
  realized_pnl: number; // cents
  total_traded: number; // cents
  resting_orders_count?: number;
}

export type OrderSide = "yes" | "no";
export type OrderAction = "buy" | "sell";

export interface PlaceOrderParams {
  ticker: string;
  side: OrderSide;
  action: OrderAction;
  count: number;
  type: "limit" | "market";
  /** Limit price in cents (1..99) for the chosen side. Required for limit orders. */
  priceCents?: number;
  clientOrderId?: string;
}

// ── Signing ─────────────────────────────────────────────
function loadPrivateKey(): crypto.KeyObject | null {
  let pem = CONFIG.KALSHI_API_PRIVATE_KEY;
  if (!pem && CONFIG.KALSHI_API_PRIVATE_KEY_PATH) {
    try {
      pem = fs.readFileSync(CONFIG.KALSHI_API_PRIVATE_KEY_PATH, "utf8");
    } catch (e) {
      console.error(`[KALSHI] Could not read private key file: ${CONFIG.KALSHI_API_PRIVATE_KEY_PATH}`);
      return null;
    }
  }
  if (!pem) return null;
  // Allow \n-escaped single-line PEMs pasted into .env
  pem = pem.replace(/\\n/g, "\n").trim();
  try {
    return crypto.createPrivateKey(pem);
  } catch (e: any) {
    console.error(`[KALSHI] Invalid RSA private key: ${e?.message || e}`);
    return null;
  }
}

const PRIVATE_KEY = loadPrivateKey();

function sign(timestamp: string, method: string, path: string): string {
  if (!PRIVATE_KEY) throw new Error("Kalshi private key not configured");
  const msg = `${timestamp}${method}${path}`;
  const signature = crypto.sign("sha256", Buffer.from(msg, "utf8"), {
    key: PRIVATE_KEY,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  });
  return signature.toString("base64");
}

export function hasCredentials(): boolean {
  return Boolean(PRIVATE_KEY && CONFIG.KALSHI_API_KEY_ID);
}

// ── Core request helper (retry + optional proxy + optional auth) ─────────
async function request<T = any>(
  method: string,
  path: string,
  opts: { body?: any; auth?: boolean; query?: Record<string, any> } = {},
): Promise<T> {
  const { body, auth = false, query } = opts;
  let url = `${CONFIG.KALSHI_API_BASE}${path}`;
  if (query) {
    const qs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    if (qs) url += `?${qs}`;
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth) {
    if (!hasCredentials()) throw new Error("Kalshi credentials missing (KALSHI_API_KEY_ID + private key)");
    const ts = Date.now().toString();
    // Path signed must include the full API path, WITHOUT the query string.
    const signPath = new URL(url).pathname;
    headers["KALSHI-ACCESS-KEY"] = CONFIG.KALSHI_API_KEY_ID;
    headers["KALSHI-ACCESS-TIMESTAMP"] = ts;
    headers["KALSHI-ACCESS-SIGNATURE"] = sign(ts, method.toUpperCase(), signPath);
  }

  const maxRetries = 3;
  let lastErr: any = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const init: any = {
        method,
        headers,
        signal: controller.signal,
        body: body ? JSON.stringify(body) : undefined,
      };
      let res: Response;
      if (proxyAgent) {
        const nodeFetch = (await import("node-fetch")).default;
        res = (await nodeFetch(url, { ...init, agent: proxyAgent } as any)) as unknown as Response;
      } else {
        res = await fetch(url, init);
      }
      clearTimeout(timer);

      const text = await res.text();
      if (!res.ok) {
        // 429 / 5xx are worth retrying; 4xx (bad request) is not.
        if ((res.status === 429 || res.status >= 500) && attempt < maxRetries - 1) {
          const delay = 1000 * Math.pow(2, attempt);
          console.log(`[KALSHI] ${res.status} on ${method} ${path} — retry in ${delay}ms`);
          await sleep(delay);
          continue;
        }
        throw new Error(`Kalshi ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
      }
      return (text ? JSON.parse(text) : {}) as T;
    } catch (err: any) {
      lastErr = err;
      const code = err?.cause?.code || err?.code || "";
      const transient =
        err.name === "AbortError" || ["ETIMEDOUT", "ENOTFOUND", "ECONNRESET", "EAI_AGAIN"].includes(code);
      if (transient && attempt < maxRetries - 1) {
        const delay = 1000 * Math.pow(2, attempt);
        console.log(`[KALSHI] Network ${code || err.name} on ${path} — retry in ${delay}ms`);
        await sleep(delay);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("Kalshi request failed");
}

// ── Market data (public) ────────────────────────────────
export async function getMarket(ticker: string): Promise<KalshiMarket | null> {
  const data = await request<{ market: KalshiMarket }>("GET", `/markets/${encodeURIComponent(ticker)}`);
  return data?.market || null;
}

export async function getMarkets(params: {
  limit?: number;
  cursor?: string;
  status?: string;
  event_ticker?: string;
} = {}): Promise<{ markets: KalshiMarket[]; cursor?: string }> {
  return request("GET", "/markets", { query: params });
}

/** Public anonymous trade feed (no trader identity — used only for liquidity/last-price sanity). */
export async function getPublicTrades(ticker: string, limit = 50): Promise<any[]> {
  const data = await request<{ trades: any[] }>("GET", "/markets/trades", { query: { ticker, limit } });
  return data?.trades || [];
}

// ── Portfolio (authenticated) ───────────────────────────
export async function getBalance(): Promise<number> {
  const data = await request<{ balance: number }>("GET", "/portfolio/balance", { auth: true });
  return data?.balance ?? 0; // cents
}

export async function getPositions(): Promise<KalshiPosition[]> {
  const data = await request<{ market_positions: KalshiPosition[] }>("GET", "/portfolio/positions", {
    auth: true,
    query: { count_filter: "position" },
  });
  return data?.market_positions || [];
}

// ── Order placement (authenticated) ─────────────────────
export async function placeOrder(p: PlaceOrderParams): Promise<any> {
  const body: any = {
    ticker: p.ticker,
    action: p.action,
    side: p.side,
    count: p.count,
    type: p.type,
    client_order_id: p.clientOrderId || crypto.randomUUID(),
  };
  if (p.type === "limit") {
    if (p.priceCents == null) throw new Error("limit order requires priceCents");
    // Kalshi takes the price on the *chosen side*: yes_price for yes, no_price for no.
    if (p.side === "yes") body.yes_price = p.priceCents;
    else body.no_price = p.priceCents;
  }
  return request("POST", "/portfolio/orders", { auth: true, body });
}
