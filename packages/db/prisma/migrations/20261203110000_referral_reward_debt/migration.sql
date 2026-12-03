-- Referral rewards (card 35.5): a lifetime record per referral, so a refund cannot refill the cap.
-- `granted_total_usd` and `taken_back_total_usd` only ever grow; `reward_debt_usd` is the part of
-- a reward that should have been taken back after a refund but had already been spent, and that
-- later rewards must cover first.
ALTER TABLE "referrals"
  ADD COLUMN "reward_debt_usd" DECIMAL(18,8) NOT NULL DEFAULT 0,
  ADD COLUMN "granted_total_usd" DECIMAL(18,8) NOT NULL DEFAULT 0,
  ADD COLUMN "taken_back_total_usd" DECIMAL(18,8) NOT NULL DEFAULT 0;

-- Existing referrals: the totals from their reward postings, and as debt whatever the referrer
-- received and kept beyond the reward the books still show.
UPDATE "referrals" r
   SET "granted_total_usd" = s."granted",
       "taken_back_total_usd" = s."taken",
       "reward_debt_usd" = GREATEST(s."granted" - s."taken" - r."rewarded_usd", 0)
  FROM (
    SELECT "referral_id",
           COALESCE(SUM("amount_usd") FILTER (WHERE "amount_usd" > 0), 0) AS "granted",
           COALESCE(-SUM("amount_usd") FILTER (WHERE "amount_usd" < 0), 0) AS "taken"
      FROM "referral_rewards" GROUP BY "referral_id"
  ) s
 WHERE s."referral_id" = r."id";
