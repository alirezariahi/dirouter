-- Customer notifications (card 36.2): per-organization preferences, the portal inbox, what was
-- last announced about each public model, and the operator's announcement banner.
CREATE TABLE "notification_preferences" (
    "organization_id" TEXT NOT NULL,
    "events" JSONB NOT NULL DEFAULT '{}',
    "webhook_url" TEXT,
    "webhook_secret" TEXT,
    "telegram_chat_id" TEXT,
    "low_balance_usd" DECIMAL(18,8),
    "low_balance_notified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("organization_id")
);

CREATE TABLE "customer_notifications" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "data" JSONB,
    "dedup_key" TEXT NOT NULL,
    "read_at" TIMESTAMPTZ(3),
    "pending_channels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "deliveries" JSONB NOT NULL DEFAULT '{}',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_notifications_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "model_notice_states" (
    "model_id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "prices" JSONB NOT NULL,
    "deprecation_date" DATE,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "model_notice_states_pkey" PRIMARY KEY ("model_id")
);

CREATE TABLE "announcements" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'info',
    "starts_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ends_at" TIMESTAMPTZ(3),
    "created_by_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "announcements_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "customer_notifications_organization_id_dedup_key_key" ON "customer_notifications"("organization_id", "dedup_key");

CREATE INDEX "customer_notifications_organization_id_created_at_idx" ON "customer_notifications"("organization_id", "created_at");

CREATE INDEX "announcements_starts_at_idx" ON "announcements"("starts_at");

ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "customer_notifications" ADD CONSTRAINT "customer_notifications_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
