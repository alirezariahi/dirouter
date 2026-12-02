-- Card 35.1: auto-recharge, stored payment methods and where a payment came from.
ALTER TABLE "payments"
  ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'customer',
  ADD COLUMN "checkout_url" TEXT,
  ADD COLUMN "save_method" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "payments_organization_id_origin_created_at_idx"
  ON "payments"("organization_id", "origin", "created_at");

CREATE TABLE "auto_recharges" (
    "organization_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "threshold_usd" DECIMAL(18,8) NOT NULL,
    "amount_usd" DECIMAL(18,8) NOT NULL,
    "provider" TEXT NOT NULL,
    "max_per_day" INTEGER NOT NULL DEFAULT 3,
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "last_attempt_at" TIMESTAMPTZ(3),
    "last_failure_reason" TEXT,
    "paused_at" TIMESTAMPTZ(3),
    "updated_by_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auto_recharges_pkey" PRIMARY KEY ("organization_id")
);

CREATE TABLE "stored_payment_methods" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "customer_ref" TEXT NOT NULL,
    "method_ref" TEXT NOT NULL,
    "label" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stored_payment_methods_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stored_payment_methods_organization_id_provider_key"
  ON "stored_payment_methods"("organization_id", "provider");

ALTER TABLE "auto_recharges" ADD CONSTRAINT "auto_recharges_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "stored_payment_methods" ADD CONSTRAINT "stored_payment_methods_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
