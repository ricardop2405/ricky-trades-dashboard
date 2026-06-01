import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend } from "recharts";
import { History } from "lucide-react";

interface HistRow {
  platform: string;
  lag_seconds: number;
  measured_at: string;
}

// Stable color per platform (matches the leaderboard's accent palette).
const PLATFORM_COLORS: Record<string, string> = {
  triad: "hsl(155 90% 48%)",
  jupiter: "hsl(35 95% 55%)",
  dflow: "hsl(265 85% 65%)",
  kalshi: "hsl(200 90% 55%)",
  polymarket: "hsl(330 85% 60%)",
};
const FALLBACK_COLORS = ["hsl(155 90% 48%)", "hsl(35 95% 55%)", "hsl(265 85% 65%)", "hsl(200 90% 55%)", "hsl(330 85% 60%)"];

function colorFor(platform: string, index: number): string {
  const key = platform.replace(/^spot:/, "");
  return PLATFORM_COLORS[key] ?? FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}

/**
 * Lag-over-time chart. Each line is a platform's measured lag (seconds) across
 * successive scan windows, so you can see how the ranking — and the winner —
 * shifts across the day rather than just the latest snapshot.
 */
export const LagHistoryChart = () => {
  const [data, setData] = useState<Record<string, number | string>[]>([]);
  const [platforms, setPlatforms] = useState<string[]>([]);

  const load = async () => {
    const { data: rows } = await supabase
      .from("market_lag_history")
      .select("platform, lag_seconds, measured_at")
      .order("measured_at", { ascending: false })
      .limit(500);
    if (!rows) return;

    // Pivot: one row per measured_at timestamp, one column per platform.
    const byTime = new Map<string, Record<string, number | string>>();
    const seen = new Set<string>();
    for (const r of rows as HistRow[]) {
      if (r.platform.startsWith("spot:")) continue; // spot is the reference, lag is always 0
      seen.add(r.platform);
      const key = r.measured_at;
      const bucket = byTime.get(key) ?? { time: new Date(r.measured_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) };
      bucket[r.platform] = Number(r.lag_seconds);
      byTime.set(key, bucket);
    }

    // Chronological order (we fetched newest-first).
    const ordered = [...byTime.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);
    setData(ordered);
    setPlatforms([...seen].sort());
  };

  useEffect(() => {
    load();
    const channel = supabase
      .channel("market-lag-history")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "market_lag_history" }, () => load())
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  return (
    <Card className="glass border-border/30">
      <CardHeader className="pb-2 px-4 pt-3">
        <CardTitle className="text-sm font-mono flex items-center gap-2">
          <History className="h-4 w-4 text-accent" />
          LAG HISTORY
          <span className="text-[10px] font-mono text-muted-foreground font-normal ml-auto">
            seconds behind spot, over time
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-2 pb-3">
        {data.length === 0 ? (
          <div className="flex items-center justify-center py-12 text-muted-foreground">
            <p className="text-xs font-mono">No history yet — run the lag-scanner engine</p>
          </div>
        ) : (
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <XAxis
                  dataKey="time"
                  tick={{ fontSize: 9, fill: "hsl(225 12% 42%)", fontFamily: "JetBrains Mono" }}
                  axisLine={{ stroke: "hsl(225 15% 12%)" }}
                  tickLine={false}
                  interval="preserveStartEnd"
                  minTickGap={40}
                />
                <YAxis
                  tick={{ fontSize: 9, fill: "hsl(225 12% 42%)", fontFamily: "JetBrains Mono" }}
                  axisLine={false}
                  tickLine={false}
                  width={36}
                  tickFormatter={(v) => `${v}s`}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "hsl(225 20% 6%)",
                    border: "1px solid hsl(225 15% 15%)",
                    borderRadius: "10px",
                    fontSize: "11px",
                    fontFamily: "JetBrains Mono",
                    color: "hsl(210 20% 90%)",
                  }}
                  formatter={(value: number, name: string) => [`${Number(value).toFixed(1)}s`, name]}
                />
                <Legend wrapperStyle={{ fontSize: "10px", fontFamily: "JetBrains Mono" }} />
                {platforms.map((p, i) => (
                  <Line
                    key={p}
                    type="monotone"
                    dataKey={p}
                    stroke={colorFor(p, i)}
                    strokeWidth={2}
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </CardContent>
    </Card>
  );
};
