-- Sprint 6, card 35.5: discount coupons for top-ups, referral codes and referral rewards.

-- AlterTable
ALTER TABLE "payments" ADD COLUMN "coupon_id" TEXT,
ADD COLUMN "discount_usd" DECIMAL(18,8) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "coupons" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "percent" DECIMAL(6,2),
    "amount_usd" DECIMAL(18,8),
    "max_discount_usd" DECIMAL(18,8),
    "min_topup_usd" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "max_redemptions" INTEGER,
    "per_organization" INTEGER NOT NULL DEFAULT 1,
    "redemptions" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coupons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coupon_redemptions" (
    "id" TEXT NOT NULL,
    "coupon_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "discount_usd" DECIMAL(18,8) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coupon_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_codes" (
    "organization_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_codes_pkey" PRIMARY KEY ("organization_id")
);

-- CreateTable
CREATE TABLE "referrals" (
    "id" TEXT NOT NULL,
    "referrer_organization_id" TEXT NOT NULL,
    "referred_organization_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "blocked_reason" TEXT,
    "reward_base_usd" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "rewarded_usd" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "qualified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referrals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_rewards" (
    "id" TEXT NOT NULL,
    "referral_id" TEXT NOT NULL,
    "amount_usd" DECIMAL(18,8) NOT NULL,
    "base_usd" DECIMAL(18,8) NOT NULL,
    "transaction_id" TEXT NOT NULL,
    "grant_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_rewards_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "coupons_code_key" ON "coupons"("code");

-- CreateIndex
CREATE UNIQUE INDEX "coupon_redemptions_payment_id_key" ON "coupon_redemptions"("payment_id");

-- CreateIndex
CREATE INDEX "coupon_redemptions_coupon_id_organization_id_idx" ON "coupon_redemptions"("coupon_id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "referral_codes_code_key" ON "referral_codes"("code");

-- CreateIndex
CREATE UNIQUE INDEX "referrals_referred_organization_id_key" ON "referrals"("referred_organization_id");

-- CreateIndex
CREATE INDEX "referrals_referrer_organization_id_idx" ON "referrals"("referrer_organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "referral_rewards_transaction_id_key" ON "referral_rewards"("transaction_id");

-- CreateIndex
CREATE INDEX "referral_rewards_referral_id_idx" ON "referral_rewards"("referral_id");

-- AddForeignKey
ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_coupon_id_fkey" FOREIGN KEY ("coupon_id") REFERENCES "coupons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_rewards" ADD CONSTRAINT "referral_rewards_referral_id_fkey" FOREIGN KEY ("referral_id") REFERENCES "referrals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A coupon is one kind or the other, and an organization never refers itself.
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_kind_value" CHECK (
  ("kind" = 'percent' AND "percent" > 0 AND "percent" <= 100 AND "amount_usd" IS NULL)
  OR ("kind" = 'amount' AND "amount_usd" > 0 AND "percent" IS NULL));
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_not_self"
  CHECK ("referrer_organization_id" <> "referred_organization_id");
