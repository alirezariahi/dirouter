-- Platform baseline guardrails and monitor-only mode (card 39.4). A baseline policy lives in the
-- platform organization and applies to every organization; an organization can only make it
-- stricter, with an override row.
ALTER TABLE "guardrail_policies"
  ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'enforce',
  ADD COLUMN "baseline" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "guardrail_policies_baseline_idx" ON "guardrail_policies"("baseline");

CREATE TABLE "guardrail_baseline_overrides" (
    "organization_id" TEXT NOT NULL,
    "policy_id" TEXT NOT NULL,
    "action" TEXT,
    "mode" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "guardrail_baseline_overrides_pkey" PRIMARY KEY ("organization_id", "policy_id")
);

CREATE INDEX "guardrail_baseline_overrides_policy_id_idx" ON "guardrail_baseline_overrides"("policy_id");

ALTER TABLE "guardrail_baseline_overrides"
  ADD CONSTRAINT "guardrail_baseline_overrides_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "guardrail_baseline_overrides_policy_id_fkey"
    FOREIGN KEY ("policy_id") REFERENCES "guardrail_policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
