-- The member an MCP tool call was made for (sprint 7 review): the user X-DiRouter-User-Token named,
-- whose per-user connection the call used, or the key's user.
ALTER TABLE "mcp_tool_calls" ADD COLUMN "user_id" TEXT;
