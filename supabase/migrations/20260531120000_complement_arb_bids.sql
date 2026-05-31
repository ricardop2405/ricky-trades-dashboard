-- Yes/No Complement Arbitrage
--
-- The scanner already stores ask prices (yes_price / no_price) which let us
-- detect the BUY-BOTH case (asks sum to < $1.00). To also detect the
-- SELL-BOTH case (bids sum to > $1.00 → short both sides and collect the
-- spread), we need the best bid for each side as well.
ALTER TABLE public.prediction_markets
  ADD COLUMN IF NOT EXISTS yes_bid numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS no_bid numeric NOT NULL DEFAULT 0;
