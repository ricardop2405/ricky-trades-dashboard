// Polymarket public API client for trader scanning.
// Leaderboard: https://lb-api.polymarket.com (top traders by profit/volume)
// Positions:   https://data-api.polymarket.com (per-wallet position history)
// Both APIs are public and CORS-enabled, so they are called directly from the browser.

const LEADERBOARD_API = "https://lb-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";

export type LeaderboardWindow = "1d" | "7d" | "30d" | "all";

export interface LeaderboardEntry {
  proxyWallet: string;
  amount: number;
  pseudonym: string | null;
  name: string | null;
  profileImage: string | null;
}

export interface PolymarketPosition {
  conditionId: string;
  title: string;
  outcome: string;
  size: number;
  avgPrice: number;
  curPrice: number;
  totalBought: number;
  initialValue: number;
  currentValue: number;
  cashPnl: number;
  realizedPnl: number;
  redeemable: boolean;
  slug: string;
  endDate: string | null;
}

export interface TraderStats {
  address: string;
  displayName: string;
  profileImage: string | null;
  leaderboardProfit: number;
  totalPositions: number;
  resolvedPositions: number;
  wins: number;
  losses: number;
  /** Win rate over resolved positions, 0-1. Null when no resolved positions. */
  winRate: number | null;
  realizedPnl: number;
  openPositions: number;
  error?: string;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`Polymarket API ${res.status} for ${new URL(url).pathname}`);
  }
  return res.json() as Promise<T>;
}

export async function fetchProfitLeaderboard(
  window: LeaderboardWindow,
  limit: number
): Promise<LeaderboardEntry[]> {
  const data = await fetchJson<Record<string, unknown>[]>(
    `${LEADERBOARD_API}/profit?window=${window}&limit=${limit}`
  );
  return data
    .map((row) => ({
      proxyWallet: String(row.proxyWallet ?? row.address ?? ""),
      amount: Number(row.amount ?? 0),
      pseudonym: (row.pseudonym as string) ?? null,
      name: (row.name as string) ?? null,
      profileImage: (row.profileImage as string) ?? null,
    }))
    .filter((row) => row.proxyWallet.length > 0);
}

export async function fetchPositions(address: string): Promise<PolymarketPosition[]> {
  const data = await fetchJson<Record<string, unknown>[]>(
    `${DATA_API}/positions?user=${address}&limit=500&sortBy=CURRENT`
  );
  return data.map((row) => ({
    conditionId: String(row.conditionId ?? ""),
    title: String(row.title ?? ""),
    outcome: String(row.outcome ?? ""),
    size: Number(row.size ?? 0),
    avgPrice: Number(row.avgPrice ?? 0),
    curPrice: Number(row.curPrice ?? 0),
    totalBought: Number(row.totalBought ?? 0),
    initialValue: Number(row.initialValue ?? 0),
    currentValue: Number(row.currentValue ?? 0),
    cashPnl: Number(row.cashPnl ?? 0),
    realizedPnl: Number(row.realizedPnl ?? 0),
    redeemable: Boolean(row.redeemable),
    slug: String(row.slug ?? ""),
    endDate: (row.endDate as string) ?? null,
  }));
}

/** A position counts as resolved when its market has settled: winning shares are
 *  redeemable at $1 and losing shares trade at $0. */
function isResolved(p: PolymarketPosition): boolean {
  return p.redeemable || p.curPrice >= 0.999 || p.curPrice <= 0.001;
}

export function computeTraderStats(
  entry: LeaderboardEntry,
  positions: PolymarketPosition[]
): TraderStats {
  const resolved = positions.filter(isResolved);
  const wins = resolved.filter((p) => p.cashPnl > 0).length;
  const losses = resolved.length - wins;
  return {
    address: entry.proxyWallet,
    displayName:
      entry.name || entry.pseudonym || `${entry.proxyWallet.slice(0, 6)}…${entry.proxyWallet.slice(-4)}`,
    profileImage: entry.profileImage,
    leaderboardProfit: entry.amount,
    totalPositions: positions.length,
    resolvedPositions: resolved.length,
    wins,
    losses,
    winRate: resolved.length > 0 ? wins / resolved.length : null,
    realizedPnl: positions.reduce((sum, p) => sum + p.realizedPnl, 0),
    openPositions: positions.length - resolved.length,
  };
}

/** Fetch leaderboard traders and compute win-rate stats for each, with limited
 *  concurrency so the data API isn't hammered. Reports progress per trader. */
export async function scanTopTraders(
  window: LeaderboardWindow,
  limit: number,
  onProgress?: (done: number, total: number) => void
): Promise<TraderStats[]> {
  const leaderboard = await fetchProfitLeaderboard(window, limit);
  const results: TraderStats[] = new Array(leaderboard.length);
  let done = 0;
  let cursor = 0;

  const worker = async () => {
    while (cursor < leaderboard.length) {
      const index = cursor++;
      const entry = leaderboard[index];
      try {
        const positions = await fetchPositions(entry.proxyWallet);
        results[index] = computeTraderStats(entry, positions);
      } catch (e) {
        results[index] = {
          ...computeTraderStats(entry, []),
          error: e instanceof Error ? e.message : "fetch failed",
        };
      }
      done++;
      onProgress?.(done, leaderboard.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(5, leaderboard.length) }, worker));
  return results;
}
