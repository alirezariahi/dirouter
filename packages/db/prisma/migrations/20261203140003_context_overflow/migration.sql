-- Card 43.3: what the gateway does when no candidate has enough context for a request.
-- `error` keeps the behaviour from before; `truncate` drops the oldest turns; `summarize` replaces
-- them with a summary written by `context_summary_model`.
ALTER TABLE "organizations" ADD COLUMN "context_overflow" TEXT NOT NULL DEFAULT 'error',
ADD COLUMN "context_summary_model" TEXT;
