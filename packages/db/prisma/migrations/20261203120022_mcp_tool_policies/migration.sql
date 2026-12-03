-- Tool access policies with expressions and a log-only mode (card 38.4).
CREATE TABLE "mcp_tool_policies" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "mode" TEXT NOT NULL DEFAULT 'enforce',
    "effect" TEXT NOT NULL,
    "condition" TEXT NOT NULL,
    "message" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mcp_tool_policies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mcp_tool_policies_organization_id_priority_idx" ON "mcp_tool_policies"("organization_id", "priority");

-- AlterTable
ALTER TABLE "mcp_tool_calls" ADD COLUMN "policy" JSONB;
