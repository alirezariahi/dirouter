-- A key created through DiRouter's MCP server (`create_api_key`, card 20.2) remembers the key
-- it was created with. The parent's key budgets cover the child as well (the gateway counts both
-- on the parent's counters), so child keys cannot multiply what the parent may spend.
ALTER TABLE "api_keys" ADD COLUMN "parent_key_id" TEXT;

CREATE INDEX "api_keys_parent_key_id_idx" ON "api_keys"("parent_key_id");
