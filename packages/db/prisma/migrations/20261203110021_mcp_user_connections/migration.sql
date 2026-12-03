-- CreateTable
CREATE TABLE "mcp_user_connections" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "issuer" TEXT,
    "scope" TEXT,
    "access_token_enc" TEXT,
    "refresh_token_enc" TEXT,
    "expires_at" TIMESTAMPTZ(3),
    "status" TEXT NOT NULL DEFAULT 'connected',
    "last_refreshed_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mcp_user_connections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mcp_user_connections_organization_id_idx" ON "mcp_user_connections"("organization_id");

-- CreateIndex
CREATE INDEX "mcp_user_connections_user_id_idx" ON "mcp_user_connections"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_user_connections_server_id_user_id_key" ON "mcp_user_connections"("server_id", "user_id");

-- AddForeignKey
ALTER TABLE "mcp_user_connections" ADD CONSTRAINT "mcp_user_connections_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "mcp_servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_user_connections" ADD CONSTRAINT "mcp_user_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

