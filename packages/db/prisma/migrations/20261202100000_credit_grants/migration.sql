-- Sprint 6, card 35.2: credit that expires and time-limited packages.

-- CreateTable
CREATE TABLE "credit_grants" (
    "id" TEXT NOT NULL,
    "wallet_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "source_ref" TEXT,
    "amount_usd" DECIMAL(18,8) NOT NULL,
    "remaining_usd" DECIMAL(18,8) NOT NULL,
    "allowed_models" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "expires_at" TIMESTAMPTZ(3),
    "expired_at" TIMESTAMPTZ(3),
    "transaction_id" TEXT NOT NULL,
    "expiry_transaction_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_packages" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "price_usd" DECIMAL(18,8) NOT NULL,
    "bonus_percent" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "validity_days" INTEGER NOT NULL,
    "allowed_models" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "credit_packages_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "payments" ADD COLUMN "package_id" TEXT;

-- AlterTable
ALTER TABLE "gift_code_batches" ADD COLUMN "credit_valid_days" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "credit_grants_transaction_id_key" ON "credit_grants"("transaction_id");

-- CreateIndex
CREATE INDEX "credit_grants_wallet_id_expires_at_idx" ON "credit_grants"("wallet_id", "expires_at");

-- CreateIndex
CREATE INDEX "credit_grants_expires_at_idx" ON "credit_grants"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "credit_packages_name_key" ON "credit_packages"("name");

-- AddForeignKey
ALTER TABLE "credit_grants" ADD CONSTRAINT "credit_grants_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A grant never holds more than it was given, and never less than nothing.
ALTER TABLE "credit_grants" ADD CONSTRAINT "credit_grants_remaining_in_range"
  CHECK ("amount_usd" > 0 AND "remaining_usd" >= 0 AND "remaining_usd" <= "amount_usd");
ALTER TABLE "credit_packages" ADD CONSTRAINT "credit_packages_sane"
  CHECK ("price_usd" > 0 AND "bonus_percent" >= 0 AND "validity_days" > 0);

-- Where credit goes when it expires unused.
INSERT INTO "wallets" ("id", "kind", "code", "updated_at") VALUES
  ('wal_system_expired', 'system', 'expired', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;
