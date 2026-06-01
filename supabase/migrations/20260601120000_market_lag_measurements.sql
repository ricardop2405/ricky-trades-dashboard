-- Data-source lag leaderboard for prediction markets.
-- One row per (platform, asset): how far that platform's implied odds lag the
-- underlying spot price source. Longest lag = biggest late-stage arb edge.
CREATE TABLE public.market_lag_measurements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform text NOT NULL,
  asset text NOT NULL DEFAULT 'BTC',
  spot_source text NOT NULL,
  lag_seconds numeric NOT NULL DEFAULT 0,      -- positive = platform trails spot
  correlation numeric NOT NULL DEFAULT 0,      -- peak cross-correlation [-1, 1]
  confident boolean NOT NULL DEFAULT false,    -- correlation cleared threshold
  samples integer NOT NULL DEFAULT 0,
  sample_interval_ms integer NOT NULL DEFAULT 1000,
  stale_ratio numeric NOT NULL DEFAULT 0,      -- fraction of ticks with no fresh update
  avg_fetch_latency_ms numeric,                -- avg time to fetch a fresh quote
  last_value numeric,                          -- last implied probability seen
  measured_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (platform, asset)
);

ALTER TABLE public.market_lag_measurements ENABLE ROW LEVEL SECURITY;

-- Non-sensitive market telemetry: public read, service-role write (matches
-- the prediction_markets policy pattern).
CREATE POLICY "public_read_market_lag_measurements"
  ON public.market_lag_measurements FOR SELECT TO anon, authenticated USING (true);

CREATE POLICY "service_role_write_market_lag_measurements"
  ON public.market_lag_measurements FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE INDEX idx_market_lag_lag_seconds ON public.market_lag_measurements (asset, lag_seconds DESC);

-- Live dashboard updates.
ALTER PUBLICATION supabase_realtime ADD TABLE public.market_lag_measurements;
