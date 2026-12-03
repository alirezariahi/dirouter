-- Credential of an external guardrail service or the signing secret of a guardrail webhook
-- (cards 39.1 and 39.2), encrypted with MASTER_KEY; never returned by the API.
ALTER TABLE "guardrail_policies" ADD COLUMN "secret_enc" TEXT;
