-- The gateway's request id is now always its own (never the client's `x-request-id`), because it
-- keys billing: a client that could repeat an id had every later request dropped as a duplicate.
-- The id the client sent is kept here for correlation and for the lookup endpoint, scoped to the
-- organization. It is not unique.
ALTER TABLE "request_log" ADD COLUMN "client_request_id" TEXT;

CREATE INDEX "request_log_organization_id_client_request_id_idx" ON "request_log"("organization_id", "client_request_id");
