-- Human approval for sensitive MCP tool calls (card 38.5).
ALTER TABLE "mcp_tool_policies" ADD COLUMN "approval_timeout_seconds" INTEGER,
ADD COLUMN "approval_channel_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "mcp_tool_calls" ADD COLUMN "approval_id" TEXT;

-- CreateTable
CREATE TABLE "mcp_tool_approvals" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "api_key_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "virtual_server_id" TEXT,
    "tool" TEXT NOT NULL,
    "tool_name" TEXT NOT NULL,
    "arguments" JSONB NOT NULL,
    "policy_id" TEXT NOT NULL,
    "policy_name" TEXT NOT NULL,
    "end_user" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requested_at" TIMESTAMPTZ(3) NOT NULL,
    "deadline" TIMESTAMPTZ(3) NOT NULL,
    "decided_at" TIMESTAMPTZ(3),
    "decided_by_id" TEXT,
    "comment" TEXT,
    "notified_at" TIMESTAMPTZ(3),
    "notify_errors" JSONB,

    CONSTRAINT "mcp_tool_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mcp_tool_approvals_organization_id_status_requested_at_idx" ON "mcp_tool_approvals"("organization_id", "status", "requested_at");
