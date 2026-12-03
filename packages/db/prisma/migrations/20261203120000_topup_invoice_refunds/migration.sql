-- An official top-up invoice is issued for the payment less the refunds already made, and
-- records what it deducted.
ALTER TABLE "topup_invoices"
  ADD COLUMN "refunded_usd" DECIMAL(18,8) NOT NULL DEFAULT 0,
  ADD COLUMN "refunded_minor" BIGINT NOT NULL DEFAULT 0;
