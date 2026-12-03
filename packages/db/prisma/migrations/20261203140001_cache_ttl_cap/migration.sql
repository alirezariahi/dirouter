-- Card 43.1: an organization's ceiling on the exact-cache TTL, in seconds (null means no cap).
ALTER TABLE "organizations" ADD COLUMN "cache_max_ttl_seconds" INTEGER;
