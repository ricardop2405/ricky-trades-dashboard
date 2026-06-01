-- Append-only history of lag measurements so we can see how the ranking shifts
-- across the day (the laggiest venue at 2am isn't the laggiest during a US-session
-- spike). The `market_lag_measurements` table holds only the latest snapshot;
-- this one keeps the full time-series.
CREATE TABLE public.market_lag_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform text NOT NULL,
  asset text NOT NULL DEFAULT 'BTC',
  spot_source text NOT NULL,
  lag_seconds numeric NOT NULL DEFAULT 0,
  correlation numeric NOT NULL DEFAULT 0,
  confident boolean NOT NULL DEFAULT false,
  is_winner boolean NOT NULL DEFAULT false,   -- laggiest confident venue this emit
  measured_at timestamp with time zone NOT NULL DEFAULT now()
);

ALTER TABLE public.market_lag_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY "public_read_market_lag_history"
  ON public.market_lag_history FOR SELECT TO anon, authenticated USING (true);

CREATE POLICY "service_role_write_market_lag_history"
  ON public.market_lag_history FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE INDEX idx_market_lag_history_asset_time ON public.market_lag_history (asset, measured_at DESC);

ALTER PUBLICATION supabase_realtime ADD TABLE public.market_lag_history;
