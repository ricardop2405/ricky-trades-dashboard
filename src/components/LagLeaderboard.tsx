import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Gauge, Timer, Trophy } from "lucide-react";

interface LagRow {
  platform: string;
  asset: string;
  spot_source: string;
  lag_seconds: number;
  correlation: number;
  confident: boolean;
  samples: number;
  stale_ratio: number;
  avg_fetch_latency_ms: number | null;
  measured_at: string;
}

/**
 * Data-source lag leaderboard. Ranks each prediction-market platform by how far
 * its implied odds trail the underlying spot price — the longer the lag, the
 * bigger the late-stage arbitrage edge.
 */
export const LagLeaderboard = () => {
  const [rows, setRows] = useState<LagRow[]>([]);
  const [lastMeasured, setLastMeasured] = useState<string | null>(null);

  const load = async () => {
    const { data } = await supabase
      .from("market_lag_measurements")
      .select("*")
      .order("lag_seconds", { ascending: false });
    if (data) {
      setRows(data as LagRow[]);
      if (data.length > 0) {
        setLastMeasured(
          data.reduce((latest, r) => (r.measured_at > latest ? r.measured_at : latest), data[0].measured_at)
        );
      }
    }
  };

  useEffect(() => {
    load();
    const channel = supabase
      .channel("market-lag")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "market_lag_measurements" },
        () => load()
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  const spotSource = rows[0]?.spot_source ?? "—";
  const asset = rows[0]?.asset ?? "BTC";
  // Winner = laggiest confident, genuinely-slow venue (biggest edge).
  const winner = rows.find((r) => r.confident && r.lag_seconds > 0) ?? null;

  return (
    <Card className="glass border-border/30 h-full">
      <CardHeader className="pb-2 px-4 pt-3">
        <CardTitle className="text-sm font-mono flex items-center gap-2">
          <Gauge className="h-4 w-4 text-accent" />
          DATA-SOURCE LAG LEADERBOARD
          <span className="text-[10px] font-mono text-muted-foreground font-normal ml-auto">
            {asset} vs {spotSource}
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-2 pb-2">
        {winner && (
          <div className="mx-1 mb-2 flex items-center gap-2 rounded-md border border-primary/40 bg-primary/10 px-3 py-2">
            <Trophy className="h-4 w-4 text-primary shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-[9px] font-mono text-muted-foreground uppercase tracking-widest">
                Laggiest venue — biggest edge
              </p>
              <p className="text-sm font-mono font-bold text-primary truncate uppercase">
                {winner.platform}
              </p>
            </div>
            <div className="text-right shrink-0">
              <p className="text-lg font-mono font-bold text-primary leading-none">
                {winner.lag_seconds.toFixed(1)}s
              </p>
              <p className="text-[9px] font-mono text-muted-foreground">r={winner.correlation.toFixed(2)}</p>
            </div>
          </div>
        )}
        {rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-muted-foreground">
            <Timer className="h-8 w-8 mb-2 opacity-40" />
            <p className="text-xs font-mono">No lag measurements yet</p>
            <p className="text-[10px] font-mono mt-1">Run the lag-scanner engine to populate</p>
          </div>
        ) : (
          <div className="space-y-1.5">
            {rows.map((r, i) => {
              // Highlight the laggiest confident feed — that's the edge.
              const isTop = i === 0 && r.confident && r.lag_seconds > 0;
              return (
                <div
                  key={`${r.platform}-${r.asset}`}
                  className={`flex items-center gap-2 px-2 py-1.5 rounded-md border ${
                    isTop ? "border-primary/40 bg-primary/5" : "border-border/20"
                  }`}
                >
                  <span className="text-[10px] font-mono text-muted-foreground w-4">{i + 1}</span>
                  <span className="text-xs font-mono flex-1 truncate uppercase">{r.platform}</span>
                  <Badge
                    variant="outline"
                    className={`font-mono text-[10px] ${
                      r.confident
                        ? r.lag_seconds > 3
                          ? "border-primary/40 text-primary bg-primary/5"
                          : "border-warning/40 text-warning bg-warning/5"
                        : "border-border/30 text-muted-foreground"
                    }`}
                  >
                    {r.lag_seconds.toFixed(1)}s
                  </Badge>
                  <span className="text-[10px] font-mono text-muted-foreground w-14 text-right">
                    r={r.correlation.toFixed(2)}
                  </span>
                  <span className="text-[10px] font-mono text-muted-foreground w-16 text-right hidden sm:inline">
                    {r.avg_fetch_latency_ms != null ? `${r.avg_fetch_latency_ms.toFixed(0)}ms` : "—"}
                  </span>
                  <Badge
                    variant="outline"
                    className={`font-mono text-[9px] ${
                      r.confident ? "border-success/40 text-success" : "border-border/30 text-muted-foreground"
                    }`}
                  >
                    {r.confident ? "CONF" : "LOW"}
                  </Badge>
                </div>
              );
            })}
          </div>
        )}
        {lastMeasured && (
          <p className="text-[10px] font-mono text-muted-foreground mt-2 px-2">
            Last measured: {new Date(lastMeasured).toLocaleTimeString()}
          </p>
        )}
      </CardContent>
    </Card>
  );
};
