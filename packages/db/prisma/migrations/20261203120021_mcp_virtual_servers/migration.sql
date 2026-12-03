-- Virtual MCP servers and toolsets (card 38.2).
CREATE TABLE "mcp_virtual_servers" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "tools" JSONB NOT NULL DEFAULT '[]',
    "team_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "project_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "api_key_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mcp_virtual_servers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_virtual_servers_organization_id_slug_key" ON "mcp_virtual_servers"("organization_id", "slug");

-- AlterTable
ALTER TABLE "mcp_tool_calls" ADD COLUMN "virtual_server_id" TEXT;
