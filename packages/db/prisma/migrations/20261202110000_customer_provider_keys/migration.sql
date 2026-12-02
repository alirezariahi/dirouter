-- Customer BYOK (card 35.8): a customer's own key for one platform provider, encrypted like a
-- credential. request_log.byok_key_id marks the requests such a key served (charged the fee only).
CREATE TABLE "customer_provider_keys" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "secret_enc" TEXT NOT NULL,
    "key_version" INTEGER NOT NULL,
    "last4" TEXT NOT NULL,
    "base_url" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "fallback" BOOLEAN NOT NULL DEFAULT false,
    "created_by_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "customer_provider_keys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "customer_provider_keys_organization_id_provider_id_key" ON "customer_provider_keys"("organization_id", "provider_id");
CREATE INDEX "customer_provider_keys_provider_id_idx" ON "customer_provider_keys"("provider_id");

ALTER TABLE "customer_provider_keys" ADD CONSTRAINT "customer_provider_keys_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customer_provider_keys" ADD CONSTRAINT "customer_provider_keys_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "request_log" ADD COLUMN "byok_key_id" TEXT;

-- The operator's switch and fee: { enabled, feePercent }, one row.
CREATE TABLE "byok_settings" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "settings" JSONB NOT NULL DEFAULT '{}',
    "updated_by" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "byok_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "byok_settings_singleton" CHECK ("id" = 'global')
);
