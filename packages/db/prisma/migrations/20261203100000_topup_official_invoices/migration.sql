-- Card 36.7: official invoices of top-ups, with the customer's legal details.
CREATE TABLE "topup_invoices" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "amount_usd" DECIMAL(18,8) NOT NULL,
    "currency" TEXT NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "exchange_rate" DECIMAL(24,8) NOT NULL,
    "amount_rials" BIGINT,
    "vat_percent" DECIMAL(5,2) NOT NULL,
    "paid_at" TIMESTAMPTZ(3) NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_tx_id" TEXT,
    "seller" JSONB,
    "buyer" JSONB NOT NULL,
    "requested_by_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "topup_invoices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "topup_invoices_number_key" ON "topup_invoices"("number");
CREATE UNIQUE INDEX "topup_invoices_payment_id_key" ON "topup_invoices"("payment_id");
CREATE INDEX "topup_invoices_organization_id_created_at_idx"
  ON "topup_invoices"("organization_id", "created_at");

ALTER TABLE "topup_invoices" ADD CONSTRAINT "topup_invoices_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
