/**
 * The dependencies of the gateway's hot path (card 4.9), shared by every handler that serves a
 * request through the proxy (chat, messages, responses, Gemini, realtime, media, batches, …).
 */
import type { CanonicalRequest, UsageEvent } from '@dirouter/contracts';
import type {
  BulkheadRegistry,
  HedgeBudget,
  RetryBudget,
  SplitHealth,
  TaskType,
} from '@dirouter/routing';
import type { Logger } from '@dirouter/shared';
import type { FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';

import type { RecordBody } from './body-capture.js';
import type { BudgetGuard } from './budget-guard.js';
import type { ExactCache, SemanticCacheClient } from './cache.js';
import type { ConfigStore } from './config-store.js';
import type { GatewayMetrics } from './metrics.js';
import type { RateLimiter } from './rate-limiter.js';
import type { ShadowRunner } from './shadow.js';
import type { Tracer } from './tracing.js';
import type { WalletGuard } from './wallet-guard.js';
import type { WebServices } from './web/service.js';
import type { WebSearchExtension } from './web-search.js';

export interface ProxyDeps {
  store: ConfigStore;
  /** Web search for the `:online` suffix (card 31.5); provided by card 30.8. */
  webSearch?: WebSearchExtension;
  budget: RetryBudget;
  /** Concurrency cap per provider and per key (card 5.7). */
  bulkheads?: BulkheadRegistry;
  /** Budget for key, project and team (card 6.3). */
  budgets?: BudgetGuard;
  /** Prepaid wallet reservations (card 19.1). */
  wallets?: WalletGuard;
  /** Distributed rate limiter (card 6.1). */
  limiter?: RateLimiter;
  /** Shutdown state (card 5.8): during drain, connections are closed after the response. */
  lifecycle?: { readonly draining: boolean; readonly signal: AbortSignal };
  pepper: string;
  logger: Logger;
  instance: string;
  /** Usage event destination (queue or outbox); never awaited. */
  emitUsage: (event: UsageEvent) => void;
  /** Shared rolling hedge budgets, keyed by ratio:window. */
  hedgeBudgets?: Map<string, HedgeBudget>;
  /** Hot-path metrics; can be omitted in unit tests. */
  metrics?: GatewayMetrics;
  /** End-of-request log, even for rejections before the usage event. */
  onRequestComplete?: (event: UsageEvent) => void;
  heartbeatMs?: number;
  /** Exact response cache (card 13.1). */
  cache?: ExactCache;
  /** pgvector semantic cache client (card 13.2); fail-open. */
  semanticCache?: SemanticCacheClient;
  /** Valkey client for previous_response_id conversation state and cache bypass bookkeeping. */
  stateRedis?: Redis;
  /** OTLP tracer (card 17.2). */
  tracer?: Tracer;
  /** Destination of captured request bodies (card 24.1); never the usage path. */
  recordBody?: RecordBody;
  /** Shadow copies of sampled requests, sent after the answer (card 32.4). */
  shadow?: ShadowRunner;
  /** Canary error rates and rollbacks, kept across snapshots (card 32.3). */
  splitHealth?: SplitHealth;
  /**
   * Web search and fetch (card 30.8). `web.serveOnline(api, req, reply)` answers a chat request in
   * online mode (search, inject the results, return the sources) for the `:online` suffix.
   */
  web?: WebServices;
  /**
   * Writes the summary of the oldest turns of a conversation too long for every candidate
   * (card 43.3), with the organization's summary model through the gateway itself. The summary
   * call carries the request's own routing restrictions and attribution (`SummaryCarry`).
   */
  summarizeWithModel?: (
    model: string,
    transcript: string,
    req: FastifyRequest,
    carry: SummaryCarry,
  ) => Promise<string | undefined>;
  /** Asks a small model for the task type when the rules are unsure (card 20.4). */
  classifyWithModel?: (
    model: string,
    request: CanonicalRequest,
    req: FastifyRequest,
  ) => Promise<TaskType | undefined>;
}

/**
 * What the summary call of a too-long conversation (card 43.3) takes over from the request it
 * shortens: the dropped turns are request data, so they may only go where the request itself may
 * go, and the call is charged to the same end user.
 */
export interface SummaryCarry {
  /** The request's own `provider` object (only/ignore, zdr, data_collection, regions, …). */
  provider?: unknown;
  /** The end user the request is attributed to (header or body `user`). */
  endUser?: string | undefined;
}
