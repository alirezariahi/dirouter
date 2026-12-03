-- Card 43.2: a key created by an agent profile's one-click setup remembers the profile, so the
-- profile's gateway-side options (provider context editing) apply to the key's requests.
ALTER TABLE "api_keys" ADD COLUMN "agent_profile_id" TEXT;

CREATE INDEX "api_keys_agent_profile_id_idx" ON "api_keys"("agent_profile_id");

ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_agent_profile_id_fkey" FOREIGN KEY ("agent_profile_id") REFERENCES "agent_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
