-- An approver is told when secret values were masked in the arguments they approve (security
-- review): how many spans, and how many characters those spans hide.
ALTER TABLE "mcp_tool_approvals" ADD COLUMN "masked_spans" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "mcp_tool_approvals" ADD COLUMN "masked_characters" INTEGER NOT NULL DEFAULT 0;
