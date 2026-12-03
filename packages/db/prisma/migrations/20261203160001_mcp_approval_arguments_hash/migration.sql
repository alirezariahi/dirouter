-- An approval binds to the exact arguments of the call (sprint 7 review): their hash, and whether
-- the approver's view of them had to be cut.
ALTER TABLE "mcp_tool_approvals" ADD COLUMN "arguments_hash" TEXT;
ALTER TABLE "mcp_tool_approvals" ADD COLUMN "arguments_truncated" BOOLEAN NOT NULL DEFAULT false;
