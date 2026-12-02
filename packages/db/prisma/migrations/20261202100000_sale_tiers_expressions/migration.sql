-- Tiered and expression-based sale prices (card 35.6).
-- models.sale_rules: { contextTiers?: [{ aboveInputTokens, multiplier?, perRequestUsd? }], expression? }
-- customer_groups.volume_tiers: [{ aboveMonthlyUsd, multiplier }], by the member's charges of the month.
ALTER TABLE "models" ADD COLUMN "sale_rules" JSONB;
ALTER TABLE "customer_groups" ADD COLUMN "volume_tiers" JSONB NOT NULL DEFAULT '[]';
