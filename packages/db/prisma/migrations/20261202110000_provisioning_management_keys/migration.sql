-- Card 36.3: a customer's management key for the provisioning API is a management token of its own
-- kind, so the portal lists and revokes exactly the keys it issued.
ALTER TABLE "management_tokens" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'management';
