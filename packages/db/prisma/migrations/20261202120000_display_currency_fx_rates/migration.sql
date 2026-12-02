-- Card 35.3: display currency per organization, automatic exchange rates, the rate recorded on
-- every top-up and the top-ups listed on invoices.
ALTER TABLE "organizations" ADD COLUMN "display_currency" TEXT NOT NULL DEFAULT 'USD';

ALTER TABLE "payments"
  ADD COLUMN "rate_source" TEXT,
  ADD COLUMN "rate_fetched_at" TIMESTAMPTZ(3),
  ADD COLUMN "rate_stale" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "invoices" ADD COLUMN "topups" JSONB;

CREATE TABLE "fx_rates" (
    "id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "rate" DECIMAL(24,8) NOT NULL,
    "source" TEXT NOT NULL,
    "fetched_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fx_rates_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "fx_rates_currency_fetched_at_idx" ON "fx_rates"("currency", "fetched_at");
