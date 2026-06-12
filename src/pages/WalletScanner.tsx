import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AlertCircle,
  Crown,
  ExternalLink,
  RefreshCw,
  Target,
  Trophy,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import {
  LeaderboardWindow,
  TraderStats,
  scanTopTraders,
} from "@/lib/polymarket";

const WINDOW_LABELS: Record<LeaderboardWindow, string> = {
  "1d": "24 HOURS",
  "7d": "7 DAYS",
  "30d": "30 DAYS",
  all: "ALL TIME",
};

const formatUsd = (n: number) =>
  n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });

const WalletScanner = () => {
  const [traders, setTraders] = useState<TraderStats[]>([]);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [window, setWindow] = useState<LeaderboardWindow>("all");
  const [traderCount, setTraderCount] = useState("25");
  const [minResolved, setMinResolved] = useState("5");
  const [lastScan, setLastScan] = useState<Date | null>(null);
  const navigate = useNavigate();

  const runScan = async () => {
    setScanning(true);
    setProgress(0);
    try {
      const results = await scanTopTraders(window, Number(traderCount), (done, total) =>
        setProgress(Math.round((done / total) * 100))
      );
      setTraders(results);
      setLastScan(new Date());
      const failed = results.filter((t) => t.error).length;
      if (failed > 0) {
        toast.warning(`Scanned ${results.length} traders, ${failed} failed to load`);
      } else {
        toast.success(`Scanned ${results.length} top traders`);
      }
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Scan failed");
    } finally {
      setScanning(false);
    }
  };

  const minResolvedNum = Number(minResolved);

  const ranked = useMemo(
    () =>
      [...traders]
        .filter((t) => !t.error)
        .sort(
          (a, b) =>
            (b.winRate ?? -1) - (a.winRate ?? -1) ||
            b.resolvedPositions - a.resolvedPositions ||
            b.leaderboardProfit - a.leaderboardProfit
        ),
    [traders]
  );

  const isPerfect = (t: TraderStats) =>
    t.winRate === 1 && t.resolvedPositions >= minResolvedNum;

  const perfectTraders = ranked.filter(isPerfect);
  const qualified = ranked.filter((t) => t.resolvedPositions >= minResolvedNum);
  const avgWinRate =
    qualified.length > 0
      ? qualified.reduce((sum, t) => sum + (t.winRate ?? 0), 0) / qualified.length
      : null;

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <header className="glass border-b border-border/30 px-6 py-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex items-center justify-center h-9 w-9 rounded-lg bg-primary/10 border border-primary/20">
              <Wallet className="h-5 w-5 text-primary" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight font-mono text-primary">
                POLYMARKET WALLET SCANNER
              </h1>
              <p className="text-[10px] font-mono text-muted-foreground tracking-widest uppercase">
                Top Trader Win-Rate Analysis
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={() => navigate("/")}
              className="text-xs font-mono text-muted-foreground hover:text-foreground transition-colors"
            >
              ← MEV Dashboard
            </button>
            <Select value={window} onValueChange={(v) => setWindow(v as LeaderboardWindow)}>
              <SelectTrigger className="w-[120px] h-8 text-xs font-mono">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(WINDOW_LABELS) as LeaderboardWindow[]).map((w) => (
                  <SelectItem key={w} value={w} className="text-xs font-mono">
                    {WINDOW_LABELS[w]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={traderCount} onValueChange={setTraderCount}>
              <SelectTrigger className="w-[110px] h-8 text-xs font-mono">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["10", "25", "50"].map((n) => (
                  <SelectItem key={n} value={n} className="text-xs font-mono">
                    TOP {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={minResolved} onValueChange={setMinResolved}>
              <SelectTrigger className="w-[130px] h-8 text-xs font-mono">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["1", "5", "10", "25"].map((n) => (
                  <SelectItem key={n} value={n} className="text-xs font-mono">
                    MIN {n} BETS
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              size="sm"
              onClick={runScan}
              disabled={scanning}
              className="font-mono text-xs"
            >
              <RefreshCw className={`h-3 w-3 mr-1 ${scanning ? "animate-spin" : ""}`} />
              {scanning ? "SCANNING..." : "SCAN NOW"}
            </Button>
          </div>
        </div>
        {scanning && <Progress value={progress} className="h-1 mt-3" />}
      </header>

      <main className="flex-1 p-3 space-y-3 max-w-[1600px] mx-auto w-full">
        {/* Stats row */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Card className="glass border-border/30">
            <CardContent className="p-3">
              <p className="text-[10px] font-mono text-muted-foreground uppercase">
                Traders Scanned
              </p>
              <p className="text-xl font-bold font-mono text-foreground">
                {ranked.length || "—"}
              </p>
            </CardContent>
          </Card>
          <Card className="glass border-border/30">
            <CardContent className="p-3">
              <p className="text-[10px] font-mono text-muted-foreground uppercase">
                100% Win Rate
              </p>
              <p className="text-xl font-bold font-mono text-primary">
                {traders.length > 0 ? perfectTraders.length : "—"}
              </p>
            </CardContent>
          </Card>
          <Card className="glass border-border/30">
            <CardContent className="p-3">
              <p className="text-[10px] font-mono text-muted-foreground uppercase">
                Avg Win Rate
              </p>
              <p className="text-xl font-bold font-mono text-accent">
                {avgWinRate !== null ? `${(avgWinRate * 100).toFixed(1)}%` : "—"}
              </p>
            </CardContent>
          </Card>
          <Card className="glass border-border/30">
            <CardContent className="p-3">
              <p className="text-[10px] font-mono text-muted-foreground uppercase">
                Top Profit ({WINDOW_LABELS[window]})
              </p>
              <p className="text-xl font-bold font-mono text-primary">
                {traders.length > 0
                  ? formatUsd(Math.max(...traders.map((t) => t.leaderboardProfit)))
                  : "—"}
              </p>
            </CardContent>
          </Card>
        </div>

        {/* Perfect win-rate callout */}
        {traders.length > 0 && (
          <Card className="glass border-primary/30">
            <CardContent className="p-3">
              <div className="flex items-center gap-3">
                <Crown className="h-5 w-5 text-warning shrink-0" />
                {perfectTraders.length > 0 ? (
                  <p className="text-xs font-mono text-foreground">
                    <span className="text-primary font-bold">
                      {perfectTraders.length} trader{perfectTraders.length > 1 ? "s" : ""}
                    </span>{" "}
                    with a 100% win rate (≥{minResolvedNum} resolved bets):{" "}
                    {perfectTraders.map((t, i) => (
                      <span key={t.address}>
                        {i > 0 && ", "}
                        <a
                          href={`https://polymarket.com/profile/${t.address}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-primary underline underline-offset-2"
                        >
                          {t.displayName}
                        </a>{" "}
                        ({t.wins}/{t.resolvedPositions})
                      </span>
                    ))}
                  </p>
                ) : (
                  <p className="text-xs font-mono text-muted-foreground">
                    No trader in this scan holds a 100% win rate with ≥{minResolvedNum}{" "}
                    resolved bets — top performers are listed below by win rate.
                  </p>
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Leaderboard table */}
        <Card className="glass border-border/30">
          <CardHeader className="pb-2 px-4 pt-3">
            <CardTitle className="text-sm font-mono flex items-center gap-2">
              <Trophy className="h-4 w-4 text-warning" />
              TRADER LEADERBOARD — RANKED BY WIN RATE
              {lastScan && (
                <span className="ml-auto text-[10px] font-normal text-muted-foreground">
                  Last scan: {lastScan.toLocaleTimeString()}
                </span>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="px-2 pb-2">
            {ranked.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
                <AlertCircle className="h-8 w-8 mb-2 opacity-40" />
                <p className="text-xs font-mono">No traders scanned yet</p>
                <p className="text-[10px] font-mono mt-1">
                  Click SCAN NOW to pull the Polymarket profit leaderboard and analyze
                  each wallet's resolved positions
                </p>
              </div>
            ) : (
              <div className="max-h-[65vh] overflow-auto">
                <Table>
                  <TableHeader>
                    <TableRow className="border-border/30">
                      <TableHead className="text-[10px] font-mono">#</TableHead>
                      <TableHead className="text-[10px] font-mono">TRADER</TableHead>
                      <TableHead className="text-[10px] font-mono">WIN RATE</TableHead>
                      <TableHead className="text-[10px] font-mono">W / L</TableHead>
                      <TableHead className="text-[10px] font-mono">RESOLVED</TableHead>
                      <TableHead className="text-[10px] font-mono">OPEN</TableHead>
                      <TableHead className="text-[10px] font-mono">
                        PROFIT ({WINDOW_LABELS[window]})
                      </TableHead>
                      <TableHead className="text-[10px] font-mono">PROFILE</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {ranked.map((t, i) => {
                      const perfect = isPerfect(t);
                      const lowSample = t.resolvedPositions < minResolvedNum;
                      return (
                        <TableRow
                          key={t.address}
                          className={`border-border/20 hover:bg-secondary/30 ${
                            perfect ? "bg-primary/5" : ""
                          }`}
                        >
                          <TableCell className="text-xs font-mono text-muted-foreground">
                            {i + 1}
                          </TableCell>
                          <TableCell className="text-xs font-mono">
                            <div className="flex items-center gap-2">
                              {perfect && <Crown className="h-3 w-3 text-warning" />}
                              <span className={perfect ? "text-primary font-bold" : ""}>
                                {t.displayName}
                              </span>
                            </div>
                            <span className="text-[9px] text-muted-foreground">
                              {t.address.slice(0, 10)}…{t.address.slice(-6)}
                            </span>
                          </TableCell>
                          <TableCell>
                            {t.winRate === null ? (
                              <span className="text-xs font-mono text-muted-foreground">
                                —
                              </span>
                            ) : (
                              <Badge
                                variant="outline"
                                className={`font-mono text-[10px] ${
                                  perfect
                                    ? "border-primary/60 text-primary bg-primary/10"
                                    : t.winRate >= 0.7
                                    ? "border-primary/40 text-primary bg-primary/5"
                                    : t.winRate >= 0.5
                                    ? "border-warning/40 text-warning bg-warning/5"
                                    : "border-destructive/40 text-destructive bg-destructive/5"
                                }`}
                              >
                                {(t.winRate * 100).toFixed(1)}%
                                {lowSample && " *"}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-xs font-mono">
                            <span className="text-primary">{t.wins}</span>
                            <span className="text-muted-foreground"> / </span>
                            <span className="text-destructive">{t.losses}</span>
                          </TableCell>
                          <TableCell className="text-xs font-mono text-foreground">
                            {t.resolvedPositions}
                          </TableCell>
                          <TableCell className="text-xs font-mono text-muted-foreground">
                            {t.openPositions}
                          </TableCell>
                          <TableCell
                            className={`text-xs font-mono ${
                              t.leaderboardProfit >= 0 ? "text-primary" : "text-destructive"
                            }`}
                          >
                            {formatUsd(t.leaderboardProfit)}
                          </TableCell>
                          <TableCell>
                            <a
                              href={`https://polymarket.com/profile/${t.address}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[10px] font-mono text-accent hover:underline"
                            >
                              VIEW <ExternalLink className="h-2.5 w-2.5" />
                            </a>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Methodology note */}
        <Card className="glass border-border/30">
          <CardContent className="p-3">
            <div className="flex items-start gap-2">
              <Target className="h-4 w-4 text-muted-foreground shrink-0 mt-0.5" />
              <p className="text-[10px] font-mono text-muted-foreground leading-relaxed">
                Traders come from the Polymarket profit leaderboard for the selected
                window. Win rate counts each resolved position still held by the wallet
                (winning shares redeemable at $1, losing shares at $0) — a win means the
                position settled with positive P&L. Positions fully sold before
                resolution aren't visible to the public API, and entries marked * have
                fewer resolved bets than the MIN BETS threshold, so treat their win
                rates as low-confidence. A 100% rate on a small sample is not predictive.
              </p>
            </div>
          </CardContent>
        </Card>
      </main>
    </div>
  );
};

export default WalletScanner;
