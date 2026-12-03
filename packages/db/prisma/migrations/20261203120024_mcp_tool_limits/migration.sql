-- Per-tool rate limit, budget and cost (card 38.6).
CREATE TABLE "mcp_tool_limits" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "api_key_id" TEXT,
    "per_key" BOOLEAN NOT NULL DEFAULT true,
    "requests_per_minute" INTEGER,
    "max_concurrency" INTEGER,
    "price_usd" DECIMAL(18,8),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mcp_tool_limits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mcp_tool_limits_organization_id_idx" ON "mcp_tool_limits"("organization_id");

-- AlterTable
ALTER TABLE "mcp_tool_calls" ADD COLUMN "cost_usd" DECIMAL(18,8);
