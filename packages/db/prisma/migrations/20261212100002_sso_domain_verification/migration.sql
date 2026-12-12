-- SSO domains need proof of ownership (security review 2026-12-12). Until now any organization
-- could list any email domain in an SSO connection, and the login page and just-in-time
-- provisioning trusted whichever connection named it first. A domain now counts only once the
-- organization has published `_dirouter-challenge.<domain>` TXT `dirouter-domain-verification=<token>`
-- and asked DiRouter to check it; a verified domain belongs to one organization only.
CREATE TABLE "sso_domains" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "verified_at" TIMESTAMPTZ(3),
    "last_checked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sso_domains_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sso_domains_organization_id_domain_key" ON "sso_domains"("organization_id", "domain");

CREATE INDEX "sso_domains_domain_idx" ON "sso_domains"("domain");

-- One organization per verified domain (not expressible in the Prisma schema).
CREATE UNIQUE INDEX "sso_domains_verified_domain_key" ON "sso_domains"("domain") WHERE "verified_at" IS NOT NULL;

ALTER TABLE "sso_domains" ADD CONSTRAINT "sso_domains_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Every domain an existing connection lists gets a row and a fresh token, unverified: it stays
-- configured but signs nobody in until its owner publishes the TXT record and verifies it.
INSERT INTO "sso_domains" ("id", "organization_id", "domain", "token", "created_at", "updated_at")
SELECT
    'ssod_' || replace(gen_random_uuid()::text, '-', ''),
    d."organization_id",
    d."domain",
    replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT c."organization_id", lower(unnest(c."allowed_domains")) AS "domain"
    FROM "sso_connections" c
) d;

-- The platform organization is the operator's own installation: its domains are treated as
-- verified, so upgrading does not lock the operator out of their own single sign-on.
UPDATE "sso_domains" SET "verified_at" = CURRENT_TIMESTAMP
WHERE "organization_id" IN (SELECT "id" FROM "organizations" WHERE "is_platform" AND "deleted_at" IS NULL);
