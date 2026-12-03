/**
 * Hot path: /v1/chat/completions and /v1/messages (card 4.9).
 * auth → validation → canonical → resolve → retry/fallback → response translation → usage event.
 */
import { createHash } from 'node:crypto';

import {
  AnthropicMessagesRequest,
  type CanonicalRequest,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type CanonicalUsage,
  type GuardrailHit,
  type GuardrailPolicy,
  type InboundApi,
  type ModelConfig,
  type RouteDecision,
  OpenAIChatCompletionRequest,
  USAGE_EVENT_SCHEMA_VERSION,
  type UsageEvent,
  type VirtualKeyConfig,
} from '@dirouter/contracts';
import { type ExternalVerdict } from '@dirouter/contracts/guardrail-engine';
import {
  estimateRequestTokens,
  pricingForServiceTier,
  estimateUsage,
  roughTokens,
} from '@dirouter/model-catalog';
import {
  type ClassifiedError,
  acceptsMedia,
  adapterForProvider,
  classified,
  classifyNetworkError,
} from '@dirouter/providers';
import {
  type AttemptResult,
  type BulkheadRegistry,
  type Candidate,
  classifyRequest,
  decideAuto,
  executeWithFallback,
  executeWithHedging,
  HedgeBudget,
  isAutoAlias,
  encodeExplanation,
  type ExplainAttempt,
  explainPlan,
  isPlanError,
  parseModelSuffixes,
  type PlanInput,
  planRoute,
  type ResolvedRoute,
  type RoutePlan,
  type RetryBudget,
  type RouteExplanation,
  withAttempts,
  type SplitHealth,
  type TaskType,
} from '@dirouter/routing';
import {
  DiRouterError,
  formatUsd,
  type Logger,
  NotFoundError,
  parseUsd,
  RateLimitError,
  UpstreamError,
  ValidationError,
  ForbiddenError,
  ulid,
} from '@dirouter/shared';
import {
  AnthropicStreamEncoder,
  GeminiInboundStreamEncoder,
  OpenAIStreamEncoder,
  ResponsesStreamEncoder,
  SSE_HEARTBEAT,
  SseParser,
  anthropicRequestToCanonical,
  canonicalToAnthropicResponse,
  canonicalToGeminiResponse,
  canonicalToOpenAIResponse,
  canonicalToResponsesResponse,
  geminiRequestToCanonical,
  mediaNeeds,
  openAIRequestToCanonical,
  responsesRequestToCanonical,
  UnsupportedContentError,
} from '@dirouter/translator';
import { GeminiGenerateContentRequest, ResponsesRequest } from '@dirouter/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';

import { authenticate, extractApiKey } from './auth.js';
import type { ConfigStore, LoadedConfig } from './config-store.js';
import type { GatewayMetrics } from './metrics.js';
import type { BudgetGuard } from './budget-guard.js';
import {
  BYOK_FALLBACK_ON,
  BYOK_HEADER,
  byokKeyOf,
  byokPlan,
  type ByokPlan,
  byokWorstCaseUnits,
  executeWithByok,
  outboundProxyFor,
  hasCustomerKeys,
  settleByokPlan,
} from './byok.js';
import {
  billRequest,
  wantsCost,
  withStreamCost,
  withUsageCost,
  ZERO_USAGE,
} from './request-cost.js';
import { type WalletGuard, worstCaseChargeUsd } from './wallet-guard.js';
import type { RateLimiter } from './rate-limiter.js';
import { admitRequest, budgetScopes, type Spent } from './spend-guard.js';
import { type Attribution, attributionFields, requestAttribution } from './attribution.js';
import {
  cacheKeyFor,
  type ExactCache,
  isCacheable,
  isSemanticCacheable,
  type SemanticCacheClient,
  semanticSettingsFor,
  semanticText,
  StreamAssembler,
} from './cache.js';
import {
  type CacheDirectives,
  cacheDirectivesOf,
  effectiveTtlSeconds,
  readsCache,
} from './cache-control.js';
import { compressRequest } from './compress.js';
import { refusesContextEditing, withBeta, withContextEditing } from './context-editing.js';
import { overflowPolicyFor, shortenForContext, TRUNCATION_HEADER } from './context-overflow.js';
import {
  aliasPolicyFor,
  dropParamsFor,
  dropReporterFor,
  PARAMS_HEADER,
  repairAnswer,
  repairKindsFor,
  repairRequest,
  shapeForCandidate,
  withoutDropParams,
} from './shaping.js';
import { externalVerdicts } from './classifiers.js';
import {
  guardChatRequest,
  guardChatResponse,
  guardContext,
  reportStage,
  StreamToolCallGuard,
} from './guardrail-pipeline.js';
import { type BodyCapture, type RecordBody, startBodyCapture } from './body-capture.js';
import { MAX_HELD_ANSWER, policiesFor, StreamGuardrailBuffer } from './guardrails.js';
import type { Tracer, TraceSpan } from './tracing.js';
import type { WebServices } from './web/service.js';
import {
  type Attributes,
  genAiOperation,
  genAiProviderName,
  genAiRequestAttributes,
  genAiResponseAttributes,
  serverAttributes,
} from './genai.js';
import { resolveCredentialKey, tokenFailure } from './credential-tokens.js';
import { callUpstream, mergeTimeouts, readErrorBody, UpstreamTimeout } from './upstream.js';
import { applyRoutingRules, applyTrafficSplit } from './routing-policy.js';
import { type AutoControls, autoControls } from './auto-controls.js';
import { clientRequestIdField, clientRequestIdOf } from './request-id.js';
import { type ShadowRunner, shadowPolicyFor } from './shadow.js';
import type { WebSearchExtension } from './web-search.js';
import {
  planErrorToClient,
  type RequestRouting,
  routingFromRequest,
  suffixedRequest,
  withoutRoutingFields,
  withSuffixes,
} from './route-request.js';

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

interface StreamOutcome {
  usage: CanonicalUsage;
  /** Provider gave no usage and the value was estimated with the tokenizer. */
  usageEstimated: boolean;
  ttftMs: number;
  /** Complete response rebuilt from the stream; present only for a clean, unmodified stream. */
  response?: CanonicalResponse | undefined;
  /** What the provider said, for `previous_response_id` continuation (set even when guarded). */
  conversation?: CanonicalResponse | undefined;
  /** The whole answer as the provider streamed it, before stream guardrails (body capture). */
  assembled?: CanonicalResponse | undefined;
  /** The service tier the provider reported on the stream (card 31.5). */
  serviceTier?: string | undefined;
}

type Outcome =
  | {
      kind: 'json';
      response: CanonicalResponse & { usage: CanonicalUsage };
      usageEstimated: boolean;
    }
  | { kind: 'stream'; result: StreamOutcome };

export function toClientError(error: ClassifiedError | undefined, reason: string): DiRouterError {
  if (!error)
    return new UpstreamError('no_available_provider', {
      message: 'No provider could serve the request',
    });
  switch (error.class) {
    case 'rate_limit':
      return new RateLimitError({
        message: error.message,
        ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      });
    // Network error messages may contain the internal address of the provider or proxy; the client only
    // gets a generic message, and details (with the masked password) are only in the server log.
    case 'timeout':
      return new UpstreamError('upstream_timeout', { message: 'Upstream request timed out' });
    case 'connection':
      return new UpstreamError('upstream_error', {
        message: 'Could not connect to the upstream provider',
      });
    case 'overloaded':
      return new UpstreamError('upstream_overloaded', { message: error.message });
    case 'bad_request':
    case 'content_filter':
      return new DiRouterError('invalid_request', {
        message: error.message,
        status: error.status ?? 400,
      });
    case 'context_length':
      return new DiRouterError('context_length_exceeded', { message: error.message });
    default:
      return new UpstreamError('upstream_error', {
        message:
          reason === 'budget' ? 'Upstream unavailable (retry budget exhausted)' : error.message,
        ...(error.status !== undefined ? { upstreamStatus: error.status } : {}),
      });
  }
}

function sendError(
  reply: FastifyReply,
  api: InboundApi,
  error: DiRouterError,
  requestId: string,
): void {
  if (error instanceof RateLimitError && error.retryAfterMs !== undefined)
    void reply.header('retry-after', String(Math.ceil(error.retryAfterMs / 1000)));
  void reply.status(error.status).send(errorPayload(api, error, requestId));
}

const GOOGLE_STATUS: Record<number, string> = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  409: 'ABORTED',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  503: 'UNAVAILABLE',
  504: 'DEADLINE_EXCEEDED',
};

/** Error shape per inbound API: Gemini-native clients do not understand OpenAI error JSON. */
export function errorPayload(api: InboundApi, error: DiRouterError, requestId: string): unknown {
  if (api === 'gemini.generate')
    return {
      error: {
        code: error.status,
        message: error.message,
        status: GOOGLE_STATUS[error.status] ?? 'INTERNAL',
      },
    };
  if (api === 'anthropic.messages') return error.toAnthropic(requestId);
  return error.toOpenAI();
}

function parseInbound(api: InboundApi, body: unknown, logger: Logger): CanonicalRequest {
  const onDrop = (field: string, reason: string) => {
    logger.debug({ field, reason }, 'field dropped in translation');
  };
  if (api === 'gemini.generate') {
    const parsed = GeminiGenerateContentRequest.safeParse(body);
    if (!parsed.success) throw validationError(parsed.error);
    return geminiRequestToCanonical(parsed.data, {
      onDrop,
      ...(typeof (body as { model?: unknown }).model === 'string'
        ? { model: (body as { model: string }).model }
        : {}),
    });
  }
  if (api === 'openai.responses') {
    const parsed = ResponsesRequest.safeParse(body);
    if (!parsed.success) throw validationError(parsed.error);
    return responsesRequestToCanonical(parsed.data, { onDrop });
  }
  const schema = api === 'openai.chat' ? OpenAIChatCompletionRequest : AnthropicMessagesRequest;
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw validationError(parsed.error);
  return api === 'openai.chat'
    ? openAIRequestToCanonical(parsed.data as OpenAIChatCompletionRequest, { onDrop })
    : anthropicRequestToCanonical(parsed.data as AnthropicMessagesRequest, { onDrop });
}

function validationError(error: {
  issues: { path: PropertyKey[]; message: string }[];
}): ValidationError {
  return new ValidationError(
    error.issues
      .slice(0, 20)
      .map((i) => ({ path: i.path.map(String).join('.') || '(body)', message: i.message })),
  );
}

/**
 * `POST /v1/messages/count_tokens` (Anthropic-compatible, card 4.9): local estimate with the tokenizer
 * and no upstream call. Claude Code and the SDK use it to manage context.
 */
/** JSON response in the shape of the inbound API. */
export function encodeResponse(
  api: InboundApi,
  response: CanonicalResponse,
  model: string,
  /** The request's tools: Responses clients get their coding-tool calls back (card 31.2). */
  tools?: CanonicalRequest['tools'],
): unknown {
  switch (api) {
    case 'gemini.generate':
      return canonicalToGeminiResponse(response, { model });
    case 'openai.responses':
      return canonicalToResponsesResponse(response, { model, tools });
    case 'anthropic.messages':
      return canonicalToAnthropicResponse(response, { model });
    default:
      return canonicalToOpenAIResponse(response, { model });
  }
}

function replayEvents(response: CanonicalResponse): CanonicalStreamEvent[] {
  const events: CanonicalStreamEvent[] = [
    { type: 'start', id: response.id, model: response.model, created: response.created },
  ];
  response.content.forEach((part, index) => {
    if (part.type === 'text' && part.text)
      events.push({ type: 'text_delta', index, text: part.text });
    else if (part.type === 'reasoning' && part.text)
      events.push({ type: 'reasoning_delta', index, text: part.text });
    else if (part.type === 'tool_call') {
      events.push({ type: 'tool_call_start', index, id: part.id, name: part.name });
      if (part.arguments)
        events.push({ type: 'tool_call_delta', index, argumentsDelta: part.arguments });
    }
    events.push({ type: 'content_end', index });
  });
  events.push({
    type: 'finish',
    finishReason: response.finishReason,
    ...(response.rawFinishReason ? { rawFinishReason: response.rawFinishReason } : {}),
  });
  return events;
}

function streamEncoderFor(
  api: InboundApi,
  canonical: CanonicalRequest,
  includeUsage: boolean,
):
  | OpenAIStreamEncoder
  | AnthropicStreamEncoder
  | GeminiInboundStreamEncoder
  | ResponsesStreamEncoder {
  if (api === 'gemini.generate') return new GeminiInboundStreamEncoder({ model: canonical.model });
  if (api === 'openai.responses')
    return new ResponsesStreamEncoder({ model: canonical.model, tools: canonical.tools });
  if (api === 'anthropic.messages') return new AnthropicStreamEncoder({ model: canonical.model });
  return new OpenAIStreamEncoder({ model: canonical.model, includeUsage });
}

export function handleCountTokens(req: FastifyRequest, reply: FastifyReply, deps: ProxyDeps): void {
  const api: InboundApi = 'anthropic.messages';
  const config = deps.store.current;
  if (!config) {
    sendError(reply, api, new DiRouterError('service_unavailable'), req.id);
    return;
  }
  try {
    const key = authenticate(config, extractApiKey(req.headers), deps.pepper, req.ip);
    // count_tokens is a messages body without max_tokens.
    const body = { max_tokens: 1, ...(req.body as Record<string, unknown> | undefined) };
    const canonical = parseInbound(api, body, deps.logger);
    if (key.allowedModels.length > 0 && !key.allowedModels.includes(canonical.model))
      throw new ForbiddenError('model_not_allowed');
    void reply.send({ input_tokens: estimateRequestTokens(canonical) });
  } catch (error) {
    sendError(
      reply,
      api,
      error instanceof DiRouterError ? error : new DiRouterError('invalid_request'),
      req.id,
    );
  }
}

export async function handleProxy(
  api: InboundApi,
  req: FastifyRequest,
  reply: FastifyReply,
  deps: ProxyDeps,
): Promise<void> {
  const state: { capture?: BodyCapture } = {};
  // Reads the cost opt-in (card 36.5) before the body is parsed: it is not a model parameter.
  wantsCost(req);
  try {
    await proxyRequest(api, req, reply, deps, state);
  } finally {
    // A stream's answer is handed over after the response has already closed.
    state.capture?.handlerDone();
  }
}

async function proxyRequest(
  api: InboundApi,
  req: FastifyRequest,
  reply: FastifyReply,
  deps: ProxyDeps,
  state: { capture?: BodyCapture },
): Promise<void> {
  const requestId = req.id;
  const started = Date.now();
  let model = 'unknown';
  // Rejected requests before the usage event are also counted. Successful/failed
  // upstream requests are recorded in runRoute; finally guarantees it for unexpected exits.
  let observed = false;
  const observeEarly = (status: number) => {
    if (observed) return;
    observed = true;
    const event: UsageEvent = {
      schemaVersion: USAGE_EVENT_SCHEMA_VERSION,
      eventId: ulid(),
      idempotencyKey: requestId,
      requestId,
      ...clientRequestIdField(req.headers),
      occurredAt: new Date(started).toISOString(),
      gatewayInstance: deps.instance,
      configVersion: deps.store.current?.version ?? 0,
      organizationId: '',
      teamId: null,
      projectId: '',
      virtualKeyId: '',
      inboundApi: api,
      requestedModel: model,
      resolvedModelId: null,
      providerId: null,
      credentialId: null,
      stream: false,
      status: status >= 200 && status < 400 ? 'success' : 'error',
      httpStatus: status,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: '0.00000000',
      usageEstimated: false,
      latencyMs: Date.now() - started,
      attempts: [],
    };
    deps.metrics?.observe(event);
    deps.onRequestComplete?.(event);
  };
  const config = deps.store.current;
  if (!config) {
    sendError(
      reply,
      api,
      new DiRouterError('service_unavailable', { message: 'Gateway has no configuration yet' }),
      requestId,
    );
    observeEarly(503);
    return;
  }

  let canonical: CanonicalRequest;
  let key;
  let requestRouting: RequestRouting;
  try {
    key = authenticate(
      config,
      // Gemini clients may send the key as `?key=` instead of a header.
      extractApiKey(
        req.headers,
        api === 'gemini.generate' ? (req.query as { key?: string } | undefined)?.key : undefined,
      ),
      deps.pepper,
      req.ip,
    );
    const body = req.body as { model?: unknown } | undefined;
    if (typeof body?.model === 'string' && body.model.length <= 256) model = body.model;
    canonical = withoutRoutingFields(parseInbound(api, req.body, deps.logger));
    // Provider preferences and fallback models (card 32.1), merged with the key's policy.
    requestRouting = routingFromRequest(config.snapshot.routingPolicies, key, req.body);
  } catch (error) {
    sendError(
      reply,
      api,
      error instanceof DiRouterError ? error : new DiRouterError('invalid_request'),
      requestId,
    );
    observeEarly(reply.statusCode);
    return;
  }

  // Model suffixes (card 31.5): `:nitro`, `:floor`, `:free`, `:online` and reasoning effort. A
  // name that exists as written (an `auto*` alias too) is never split.
  const suffix = parseModelSuffixes(
    canonical.model,
    (name) => isAutoAlias(name) || config.router.modelsFor(key, name) !== undefined,
  );
  if (suffix.suffixes.length > 0) {
    canonical = suffixedRequest(canonical, suffix);
    requestRouting = withSuffixes(requestRouting, suffix);
    if (suffix.webSearch && (!deps.webSearch || deps.webSearch.available?.() === false)) {
      sendError(
        reply,
        api,
        new DiRouterError('web_search_unavailable', {
          message:
            'The :online suffix needs web search, which is not enabled on this gateway; remove the suffix to send the request without search',
          param: 'model',
        }),
        requestId,
      );
      observeEarly(reply.statusCode);
      return;
    }
  }

  // `/v1/responses` conversation continuation (card 11.2): previous turn state lives in Valkey,
  // keyed by the public response id. Expired or unknown ids are an explicit client error.
  if (api === 'openai.responses' && deps.stateRedis) {
    const previous = (req.body as { previous_response_id?: unknown } | undefined)
      ?.previous_response_id;
    if (typeof previous === 'string' && previous.length > 0) {
      try {
        const raw = await deps.stateRedis.get(`resp:${previous}`);
        if (!raw)
          throw new DiRouterError('invalid_request', {
            message: `previous response '${previous}' was not found or has expired`,
            param: 'previous_response_id',
          });
        const stored = JSON.parse(raw) as {
          messages?: typeof canonical.messages;
          organizationId?: string;
          projectId?: string;
        };
        // A response id is only valid inside the project that produced it; for anyone else it
        // does not exist (same answer as an expired id, so ids cannot be probed).
        if (stored.organizationId !== key.organizationId || stored.projectId !== key.projectId)
          throw new DiRouterError('invalid_request', {
            message: `previous response '${previous}' was not found or has expired`,
            param: 'previous_response_id',
          });
        if (Array.isArray(stored.messages))
          canonical = { ...canonical, messages: [...stored.messages, ...canonical.messages] };
      } catch (error) {
        sendError(
          reply,
          api,
          error instanceof DiRouterError
            ? error
            : new DiRouterError('invalid_request', {
                message: 'previous response state is unreadable',
                param: 'previous_response_id',
              }),
          requestId,
        );
        observeEarly(reply.statusCode);
        return;
      }
    }
  }

  // Zero data retention (card 32.5): a ZDR requirement of the organization, project, key or the
  // request itself binds DiRouter too, not only the provider: no body capture, no response cache
  // entries and no `/v1/responses` conversation state. `store: false` (OpenAI's own flag) drops
  // only the conversation state. See docs/security/data-retention.md.
  const zeroRetention = requestRouting.dataPolicy?.requireZdr === true;
  const keepConversation =
    !zeroRetention && (req.body as { store?: unknown } | undefined)?.store !== false;

  // Request body capture (card 24.1): nothing runs unless the key's level asks for it. The answer
  // is taken from the reply as it is sent; the record is built and queued once the response has
  // closed and this handler has finished, whichever comes last.
  const capture =
    deps.recordBody && !zeroRetention
      ? startBodyCapture(
          {
            snapshot: config.snapshot,
            key,
            api,
            requestId,
            started,
            body: req.body,
            canonical,
            contentLength: Number(req.headers['content-length']) || undefined,
          },
          deps.recordBody,
          (error) => {
            deps.logger.warn({ err: error, requestId }, 'request body capture failed');
          },
        )
      : undefined;
  if (capture) {
    state.capture = capture;
    const send = reply.send.bind(reply);
    reply.send = (payload?: unknown) => {
      capture.setResponse(payload);
      return send(payload);
    };
    reply.raw.once('close', () => {
      capture.responseClosed();
    });
  }

  const settings = config.snapshot.settings;
  // Continues the caller's trace when a W3C `traceparent` header is present (card 17.2).
  // With tracing off there is no span at all, so nothing is injected into upstream requests.
  const span = deps.tracer?.enabled
    ? deps.tracer.startRequest(
        'gateway.request',
        {
          'gateway.inbound_api': api,
          'gateway.model': canonical.model,
          'gateway.stream': canonical.stream,
          'gateway.request_id': requestId,
          // GenAI semantic conventions (card 24.3); usage is on the upstream CLIENT spans.
          ...genAiRequestAttributes(api, canonical),
        },
        req.headers.traceparent,
      )
    : undefined;
  const finishSpan = (status: 'ok' | 'error', extra?: Attributes) => {
    if (!span) return;
    span.end(status, extra ?? {});
  };

  // Guardrails (card 15.1) run before routing so a blocked request never reaches a provider.
  pageGuard: {
    const policies = policiesFor(config.snapshot.guardrails, key);
    if (policies.length === 0) break pageGuard;
    // The request, then the tool results it carries (card 39.3); policies that make a call
    // (cards 23.2, 23.3, 39.1, 39.2 and 39.5) run after the local ones.
    const guard = await guardChatRequest(
      guardContext(req, deps, requestId, key, policies),
      canonical,
      estimateRequestTokens(canonical, roughTokens),
    );
    if (guard.blocked) {
      sendError(
        reply,
        api,
        new DiRouterError('invalid_request', {
          message: guard.blocked.message,
          status: 400,
        }),
        requestId,
      );
      deps.metrics?.reject('guardrail', guard.blocked.policy.type);
      finishSpan('error', { 'gateway.guardrail': guard.blocked.policy.type });
      observeEarly(reply.statusCode);
      return;
    }
    if (guard.redactions > 0)
      deps.logger.info({ requestId, redactions: guard.redactions }, 'guardrail redactions applied');
    // A service or a webhook rewrote text (card 39.1, 39.2): the stored body is rewritten alike.
    if (guard.replaced) capture?.replaced(guard.replaced);
  }

  // Context compression (card 13.3) shrinks the prompt before estimation and routing.
  let savedCompressedChars = 0;
  if (settings.compression?.enabled) {
    const compressed = compressRequest(canonical, settings.compression);
    canonical = compressed.request;
    savedCompressedChars = compressed.savedChars;
    if (compressed.savedChars > 0)
      deps.logger.debug({ requestId, ...compressed }, 'request compressed');
  }

  // Tool-call repair of the replayed history (card 31.1), when the key or header asks for it.
  canonical = repairRequest(
    withoutDropParams(canonical),
    repairKindsFor(req.headers, key),
    deps,
    requestId,
  );

  let estimatedInputTokens = estimateRequestTokens(canonical, roughTokens);
  model = canonical.model;
  // Sticky sessions (card 12.4): the configured header (default x-dirouter-session) identifies a
  // conversation; the pin is per key so two keys never share a target.
  const affinity = config.snapshot.settings.sessionAffinity;
  const affinityHeader = affinity?.enabled ? req.headers[affinity.header.toLowerCase()] : undefined;
  // Without the header, the stable prompt prefix (system prompt + first message) identifies the
  // conversation: agent CLIs resend it unchanged on every turn, which is exactly the part the
  // upstream prompt cache keys on.
  const sessionKey =
    typeof affinityHeader === 'string' && affinityHeader.length <= 200
      ? `${key.id}:${affinityHeader}`
      : affinity?.enabled
        ? promptPrefixSessionKey(key.id, canonical)
        : undefined;
  // Conditional routing rules (card 32.2) run before automatic routing and candidate selection.
  // A `route` rule replaces the name the rest of the pipeline resolves; the client-facing name in
  // the answer stays what the client sent.
  let routeName = canonical.model;
  let policy: UsageEvent['policy'];
  let ruleDecided: { id: string; name: string } | undefined;
  const budgetGuard = deps.budgets;
  const rules = await applyRoutingRules(
    config,
    key,
    req,
    canonical,
    estimatedInputTokens,
    budgetGuard ? () => budgetGuard.usage(budgetScopes(config, key)) : undefined,
  );
  if (rules && rules.trace.matched.length > 0) {
    policy = { rules: rules.trace };
    const decidedBy = rules.decision.decidedBy;
    if (decidedBy) {
      void reply.header('x-dirouter-rule', decidedBy.id);
      ruleDecided = { id: decidedBy.id, name: decidedBy.name };
    }
    if (rules.decision.reject) {
      sendError(
        reply,
        api,
        new DiRouterError('forbidden', {
          message: rules.decision.reject.message,
          status: rules.decision.reject.status,
        }),
        requestId,
      );
      deps.metrics?.reject('routing_rule', 'reject');
      finishSpan('error', { 'gateway.error': 'routing_rule' });
      observeEarly(reply.statusCode);
      return;
    }
    if (rules.decision.target) routeName = rules.decision.target;
  }
  // Canary and percentage split (card 32.3) of the name the rules left; the branch is sticky per
  // key or session, and a failing canary rolls itself back.
  const split = applyTrafficSplit(config, deps.splitHealth, key, routeName, req, reply);
  if (split) {
    policy = { ...policy, split: split.trace };
    routeName = split.target;
  }
  // The rule's or split's target is the organization's choice: the key's allow-list applied to the
  // name the client sent (checked before the rules ran), not to where a policy sends it.
  const ruleRouted = routeName !== canonical.model;

  // Automatic model choice for the `auto*` aliases (card 20.4), unless the organization defines a
  // model, alias or combo of that name itself, or the key may not use the alias.
  let routing: UsageEvent['routing'];
  // Cost tier and model sets of automatic routing (card 32.8), with the classification they use.
  let controls: AutoControls | undefined;
  let autoClassification: ReturnType<typeof classifyRequest> | undefined;
  const autoRouting = settings.autoRouting;
  if (
    autoRouting?.enabled &&
    isAutoAlias(routeName) &&
    !config.router.modelsFor(key, routeName) &&
    (ruleRouted || key.allowedModels.length === 0 || key.allowedModels.includes(routeName))
  ) {
    const alias = routeName;
    const startedAt = performance.now();
    const classification = classifyRequest(canonical, estimatedInputTokens);
    let source: 'rules' | 'model' = 'rules';
    let classifierElapsed = performance.now() - startedAt;
    if (
      alias === 'auto' &&
      autoRouting.classifierModel &&
      classification.confidence < autoRouting.classifierThreshold &&
      deps.classifyWithModel
    ) {
      const asked = await deps.classifyWithModel(autoRouting.classifierModel, canonical, req);
      if (asked) {
        classification.reasons.push(`${autoRouting.classifierModel} says ${asked}`);
        classification.taskType = asked;
        source = 'model';
      }
    }
    const held = autoControls(config, key);
    controls = held;
    autoClassification = classification;
    const decision = decideAuto(
      alias,
      autoRouting,
      classification,
      {
        modelsOf: (name) => held.permitted(config.router.modelsFor(key, name)),
        stats: config.router.stats,
        estimatedInputTokens,
        maxOutputTokens: canonical.maxOutputTokens ?? 1_024,
      },
      source,
    );
    if (source === 'rules') classifierElapsed = performance.now() - startedAt;
    if ('error' in decision) {
      sendError(
        reply,
        api,
        new NotFoundError('model_not_found', { message: decision.error, param: 'model' }),
        requestId,
      );
      finishSpan('error', { 'gateway.error': 'auto_routing' });
      observeEarly(reply.statusCode);
      return;
    }
    routing = {
      ...decision,
      reasons: [...decision.reasons, ...held.reasons()],
      classifierMicros: Math.round(classifierElapsed * 1_000),
      ...(held.policy?.costTier ? { costTier: held.policy.costTier } : {}),
    };
    void reply.header('x-dirouter-auto', `${decision.target}; type=${classification.taskType}`);
    deps.logger.debug({ requestId, routing }, 'auto routing decision');
  }
  // The alias was checked against the key above; the target is the gateway's choice, not the client's.
  if (requestRouting.clientIgnored) void reply.header('x-dirouter-preferences', 'locked');
  // Routing explanation (card 32.7): only for keys whose policy allows it, and only on request.
  const explainAllowed = requestRouting.policy.explain && wantsExplanation(req.headers);
  // Context overflow (card 43.3): when no model the request may go to has the context for it, the
  // organization may have chosen to drop or summarize the oldest turns instead of failing.
  let contextOverflow: RouteDecision['contextOverflow'];
  const overflowPolicy = overflowPolicyFor(key, req.headers);
  if (overflowPolicy) {
    // The summary call goes only where this request may go, for the same end user (tags and the
    // cost center follow from the same key and headers).
    const carry: SummaryCarry = {
      provider: (req.body as { provider?: unknown } | undefined)?.provider ?? undefined,
      endUser: requestAttribution(req.headers, canonical.user, key).endUser,
    };
    const shortened = await shortenForContext(canonical, overflowPolicy, {
      models: servableModels(config, key, {
        model: routing?.target ?? routeName,
        organizationTarget: Boolean(routing) || ruleRouted,
        fallbackModels: requestRouting.fallbackModels,
        preferences: requestRouting.preferences,
        dataPolicy: requestRouting.dataPolicy,
        freeOnly: suffix.freeOnly,
      }),
      estimate: (request) => estimateRequestTokens(request, roughTokens),
      summarize: (summaryModel, transcript) =>
        deps.summarizeWithModel?.(summaryModel, transcript, req, carry) ??
        Promise.resolve(undefined),
    });
    if (shortened) {
      canonical = shortened.request;
      estimatedInputTokens = shortened.inputTokensAfter;
      contextOverflow = {
        mode: shortened.mode,
        removedMessages: shortened.removedMessages,
        inputTokensBefore: shortened.inputTokensBefore,
        inputTokensAfter: shortened.inputTokensAfter,
      };
      void reply.header(
        TRUNCATION_HEADER,
        `${shortened.mode}; removed=${String(shortened.removedMessages)}`,
      );
      deps.logger.info({ requestId, contextOverflow }, 'context truncated');
    }
  }
  // Same planner as the routing simulator (cards 12.5 and 32.1): resolve, fallback models, then
  // provider preferences.
  const planInput = {
    key,
    model: routing?.target ?? routeName,
    // Only the rule's, split's or automatic routing's own target skips the key's allow-list; the
    // client's `models` fallbacks are the client's choice and stay limited to it.
    organizationTarget: Boolean(routing) || ruleRouted,
    fallbackModels: requestRouting.fallbackModels,
    preferences: requestRouting.preferences,
    dataPolicy: requestRouting.dataPolicy,
    freeOnly: suffix.freeOnly,
    resolve: {
      estimatedInputTokens,
      ...(canonical.maxOutputTokens !== undefined
        ? { maxOutputTokens: canonical.maxOutputTokens }
        : {}),
      ...(sessionKey ? { sessionKey } : {}),
      // Power-of-two-choices for `latency` combos (card 12.1); other strategies ignore it.
      p2c: true,
    },
  };
  // Customer BYOK (card 35.8): the same plan over the route's targets whatever the state of the
  // platform's own credentials for them. The customer's key is another account at the provider, so
  // an open breaker or a cooling platform credential must not take its target away. Planned first:
  // it reads a round-robin combo without moving it on.
  const ownPlan = hasCustomerKeys(config.snapshot, key)
    ? planRoute(config.router, {
        ...planInput,
        resolve: { ...planInput.resolve, ignoreHealth: true },
      })
    : undefined;
  let byokTargets =
    ownPlan && !isPlanError(ownPlan)
      ? byokPlan(config.snapshot, key, ownPlan.candidates)
      : undefined;
  const planned = planRoute(config.router, planInput);
  let route: RoutePlan;
  if (!isPlanError(planned)) route = planned;
  // The platform has nothing to serve the request with, the customer's own keys do.
  else if (ownPlan && !isPlanError(ownPlan) && byokTargets)
    route = { ...ownPlan, candidates: [], skipped: planned.skipped };
  else {
    const error = planErrorToClient(planned, routeName);
    if (planned.error === 'no_provider_matches_data_policy')
      deps.logger.info(
        { requestId, dataPolicy: requestRouting.dataPolicy, skipped: planned.skipped },
        'no provider satisfies the data policy',
      );
    else deps.logger.debug({ requestId, skipped: planned.skipped }, 'route failed');
    if (explainAllowed)
      void reply.header(
        EXPLAIN_HEADER,
        Buffer.from(
          JSON.stringify({
            requested: canonical.model,
            error: planned.error,
            skipped: planned.skipped,
          }),
        ).toString('base64url'),
      );
    sendError(reply, api, error, requestId);
    finishSpan('error', { 'gateway.error': planned.error });
    // A request on a split branch is always logged with its branch, so the split report counts the
    // canary requests that failed before reaching a provider (its breaker open, say) as errors too.
    if (policy?.split) {
      observed = true;
      emitUsageEvent(deps, config, {
        clientRequestId: clientRequestIdOf(req.headers),
        api,
        requestId,
        key,
        canonical,
        started,
        candidate: undefined,
        usage: undefined,
        usageEstimated: false,
        ok: false,
        httpStatus: reply.statusCode,
        ttftMs: undefined,
        errorCode: planned.error,
        attempts: [],
        policy,
      });
    } else observeEarly(reply.statusCode);
    return;
  }

  // Without fallback only the customer's own keys may serve the request: no platform candidate is
  // ever run for it, whatever happens to those keys from here on.
  if (byokTargets && !byokTargets.fallback) route.candidates.splice(0, route.candidates.length);

  // The automatic routing policy (card 32.8) holds every candidate, so a combo's fallback cannot
  // bring an expensive or excluded model back; `auto` also picks a reasoning effort.
  if (routing && controls && autoClassification) {
    const problem = controls.restrict(route);
    // The policy holds the customer's own targets as well.
    if (
      byokTargets &&
      controls.restrict({ ...route, candidates: byokTargets.candidates, skipped: [] })
    )
      byokTargets = undefined;
    if (problem && !byokTargets) {
      sendError(
        reply,
        api,
        new ForbiddenError('model_not_allowed', { message: problem, param: 'model' }),
        requestId,
      );
      finishSpan('error', { 'gateway.error': 'auto_policy' });
      observeEarly(reply.statusCode);
      return;
    }
    const effort = controls.effort(autoClassification, route, canonical.reasoning?.effort);
    if (effort) {
      canonical = { ...canonical, reasoning: { ...canonical.reasoning, effort } };
      routing = {
        ...routing,
        reasoningEffort: effort,
        reasons: [...routing.reasons, `reasoning effort ${effort}`],
      };
    }
  }

  // Documents and audio (card 27.2) only go to targets that can take them; when none can, the
  // client gets a 400 that says so instead of an answer to a request with its files removed.
  const needs = mediaNeeds(canonical);
  if (needs.documents || needs.audio) {
    const fitsMedia = (c: Candidate) => acceptsMedia(c.provider.type, c.model.capabilities, needs);
    const fits = route.candidates.filter(fitsMedia);
    const ownFits = byokTargets?.candidates.filter(fitsMedia) ?? [];
    byokTargets =
      byokTargets && ownFits.length > 0 ? { ...byokTargets, candidates: ownFits } : undefined;
    if (fits.length === 0 && !byokTargets) {
      const what = [needs.documents && 'document (PDF or file)', needs.audio && 'audio']
        .filter(Boolean)
        .join(' and ');
      sendError(
        reply,
        api,
        new DiRouterError('invalid_request', {
          message: `Model '${canonical.model}' cannot take ${what} input: no provider behind it supports it`,
          param: 'messages',
          status: 400,
        }),
        requestId,
      );
      finishSpan('error', { 'gateway.error': 'unsupported_content' });
      observeEarly(reply.statusCode);
      return;
    }
    route.candidates.splice(0, route.candidates.length, ...fits);
  }

  // The routing decision (card 32.7): the same view as the simulator's, kept with the request log
  // and, when allowed and asked for, returned in the x-dirouter-routing header.
  const explanation = explainPlan(
    byokTargets
      ? { ...route, candidates: [...byokTargets.candidates, ...route.candidates] }
      : route,
    {
      estimatedInputTokens,
      maxOutputTokens: canonical.maxOutputTokens,
      priceMultiplier: key.priceMultiplier,
      priced: (m) => ({ ...m, pricing: pricingForServiceTier(m.pricing, canonical.serviceTier) }),
      suffixes: suffix.suffixes,
      ...(ruleDecided
        ? { rule: ruleDecided }
        : routing
          ? {
              rule: {
                id: `auto:${routing.alias}`,
                name: `${routing.alias} → ${routing.target}${routing.taskType ? ` (${routing.taskType})` : ''}`,
              },
            }
          : {}),
    },
  );
  if (explainAllowed) void reply.header(EXPLAIN_HEADER, encodeExplanation(explanation));

  // Web search for the `:online` suffix (card 31.5): the extension (card 30.8) adds the results to
  // the request once the route is known, so a request that cannot be routed is never searched.
  if (suffix.webSearch && deps.webSearch) {
    try {
      canonical = await deps.webSearch.augment(canonical, {
        organizationId: key.organizationId,
        projectId: key.projectId,
        virtualKeyId: key.id,
        requestId,
        attribution: requestAttribution(req.headers, canonical.user, key),
      });
    } catch (error) {
      sendError(
        reply,
        api,
        error instanceof DiRouterError
          ? error
          : new DiRouterError('service_unavailable', { message: 'Web search failed' }),
        requestId,
      );
      finishSpan('error', { 'gateway.error': 'web_search' });
      observeEarly(reply.statusCode);
      return;
    }
  }

  // Client disconnect → abort all attempts and upstream.
  const clientGone = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) clientGone.abort(new Error('client disconnected'));
  });
  // Drain deadline reached: remaining requests are cancelled like a client disconnect.
  const onShutdown = () => {
    clientGone.abort(new Error('gateway shutting down'));
  };
  deps.lifecycle?.signal.addEventListener('abort', onShutdown, { once: true });
  reply.raw.once('close', () => deps.lifecycle?.signal.removeEventListener('abort', onShutdown));

  // Budgets and rate limits (cards 6.1, 6.3, 25.5 and 33.x; spend-guard.ts). A used-up model or
  // provider budget takes its candidates out of the route. TPM reservation = input + output cap.
  const attribution = requestAttribution(req.headers, canonical.user, key);
  const admission = await admitRequest(deps, {
    attribution,
    config,
    key,
    candidates: route.candidates,
    ...(byokTargets ? { own: byokTargets.candidates } : {}),
    requested: canonical.model,
    estimatedTokens: {
      input: estimatedInputTokens,
      output: Math.min(canonical.maxOutputTokens ?? 1_024, 8_192),
    },
    requestId,
  });
  for (const [name, value] of Object.entries(admission.headers)) void reply.header(name, value);
  if (!admission.ok) {
    sendError(reply, api, admission.error, requestId);
    deps.metrics?.reject(admission.metric.guard, admission.metric.reason);
    finishSpan('error', {
      'gateway.error':
        admission.metric.guard === 'budget' ? 'budget_exceeded' : admission.error.code,
    });
    observeEarly(reply.statusCode);
    return;
  }
  route.candidates.splice(0, route.candidates.length, ...admission.candidates);
  // Customer BYOK (card 35.8): the route's targets with this organization's own provider keys,
  // and whether the platform has a candidate of its own to fall back to.
  const byok = settleByokPlan(byokTargets, admission.own, route.candidates);
  if (!byok && route.candidates.length === 0) {
    // The organization's budgets left nothing of the customer's own targets, and the platform may
    // not (fallback off) or cannot serve the request.
    admission.cancel();
    sendError(
      reply,
      api,
      new DiRouterError('service_unavailable', {
        message: `No provider can serve '${canonical.model}'`,
      }),
      requestId,
    );
    finishSpan('error', { 'gateway.error': 'no_available_provider' });
    observeEarly(reply.statusCode);
    return;
  }

  // Prepaid wallet (card 19.1): reserve the worst-case charge so concurrent requests cannot spend
  // the same credit; the reservation becomes the real charge when the request ends.
  const walletId = key.walletId;
  if (walletId && deps.wallets) {
    // A service tier (card 31.5) is reserved at its own price, or at the standard price when that
    // is higher: the provider may not honour the tier, and then bills the standard one.
    const worstOf = (candidates: readonly Candidate[]) =>
      worstCaseChargeUsd(
        candidates.flatMap((c) => [
          { model: c.model },
          {
            model: {
              ...c.model,
              pricing: pricingForServiceTier(c.model.pricing, canonical.serviceTier),
            },
          },
        ]),
        estimatedInputTokens,
        canonical.maxOutputTokens,
        key.priceMultiplier,
      );
    // What can serve the request: the customer's own keys at the BYOK fee, and the platform's
    // candidates at the platform price while fallback to them is possible.
    const payable = byok
      ? [...byok.candidates, ...(byok.platform ? route.candidates : [])]
      : route.candidates;
    const reservation = await deps.wallets.reserve(
      walletId,
      requestId,
      byok
        ? formatUsd(
            byokWorstCaseUnits(
              byok,
              parseUsd(worstOf(byok.candidates)),
              parseUsd(worstOf(route.candidates)),
            ),
          )
        : worstOf(route.candidates),
      undefined,
      // Credit limited to some models (card 35.2) only counts when it allows every candidate.
      [...new Set(payable.map((c) => c.model.id))],
    );
    if (!reservation.ok) {
      admission.cancel();
      sendError(
        reply,
        api,
        new DiRouterError('insufficient_credit', {
          message: reservation.unavailable
            ? 'Wallet check unavailable (fail-closed), retry shortly'
            : `Insufficient credit: this request may cost up to USD ${reservation.neededUsd}, available USD ${reservation.availableUsd}`,
        }),
        requestId,
      );
      deps.metrics?.reject('wallet', reservation.unavailable ? 'unavailable' : 'insufficient');
      finishSpan('error', { 'gateway.error': 'insufficient_credit' });
      observeEarly(reply.statusCode);
      return;
    }
  }
  const settleWallet = (chargeUsd: string) => {
    if (walletId) deps.wallets?.settle(walletId, requestId, chargeUsd);
  };

  // Response caches (cards 13.1 and 13.2): exact first (cheap), then semantic (control-api,
  // fail-open and time-boxed). A hit skips the provider entirely and is billed at zero. The lookup
  // runs after the rate limit and the budget check, so a throttled or over-budget key gets no
  // answers from the cache either (a hit still counts as one request, with zero tokens).
  // Clients can opt out per request with `x-dirouter-cache: bypass` or `cache-control: no-cache`,
  // force a fresh answer with `refresh`, and choose a namespace and TTL (card 43.1).
  const cacheDirectives = cacheDirectivesOf(req.headers);
  if (cacheDirectives instanceof DiRouterError) {
    admission.cancel();
    settleWallet('0');
    sendError(reply, api, cacheDirectives, requestId);
    finishSpan('error', { 'gateway.error': 'invalid_request' });
    observeEarly(reply.statusCode);
    return;
  }
  // Zero data retention reads and writes no cache entry, whatever the client asked for.
  const cacheBypass = zeroRetention || cacheDirectives.mode === 'bypass';
  // The purges this replica knows of before the provider is called: an answer whose call started
  // before a purge that covers it is not stored afterwards (card 43.1).
  const cachePurgeSeq = deps.cache?.purgeSeq();
  if (cacheDirectives.mode === 'refresh') void reply.header('x-dirouter-cache', 'refresh');
  const firstCandidate = route.candidates[0] ?? byok?.candidates[0];
  // A cached answer is sold at the platform's price (× sale.cacheMultiplier). With BYOK and no
  // platform candidate to fall back to, the wallet holds only the fee, so such a request is never
  // answered from the cache: the customer's own key serves it, for the fee (docs/concepts/byok.md).
  const cacheAllowed = !byok || byok.platform;
  let cached: CanonicalResponse | undefined;
  let cacheKind: 'exact' | 'semantic' | undefined;
  if (!zeroRetention && readsCache(cacheDirectives) && cacheAllowed && firstCandidate) {
    if (isCacheable(canonical, settings.cache)) {
      const cacheKey = cacheKeyFor(
        key,
        canonical,
        firstCandidate.model.id,
        cacheDirectives.namespace,
      );
      cached = await deps.cache?.get(cacheKey);
      if (cached) cacheKind = 'exact';
    }
    // Independent of the exact cache: a project can run the semantic cache alone. It has no
    // namespaces, so a namespaced request never uses it (card 43.1).
    const semantic = semanticSettingsFor(settings.cache, key.projectId);
    if (
      !cached &&
      semantic &&
      deps.semanticCache &&
      cacheDirectives.namespace === '' &&
      isSemanticCacheable(canonical)
    ) {
      const hit = await deps.semanticCache.lookup({
        organizationId: key.organizationId,
        projectId: key.projectId,
        ...(semantic.embeddingModel ? { embeddingModel: semantic.embeddingModel } : {}),
        // Same name the entry was stored under (the client-facing model, alias or combo).
        model: canonical.model,
        texts: semanticText(canonical),
        threshold: semantic.threshold,
        timeoutMs: semantic.timeoutMs,
      });
      if (hit) {
        cached = hit.response;
        cacheKind = 'semantic';
      }
    }
  }
  // Response guardrails apply to cached answers too: the entry may come from another key of the
  // project, or predate a policy. A blocked entry is treated as a miss, and a redacted copy is
  // served without touching the stored one.
  if (cached) {
    const policies = policiesFor(config.snapshot.guardrails, key);
    if (policies.length > 0) {
      const copy = structuredClone(cached);
      const guard = await guardChatResponse(
        guardContext(req, deps, requestId, key, policies),
        copy,
      );
      cached = guard.blocked ? undefined : copy;
    }
  }
  if (cached) {
    admission.cancel();
    // A cached answer can be continued with previous_response_id like a fresh one.
    if (keepConversation) storeResponseState(deps, api, key, canonical, cached);
    deps.metrics?.cacheHit(cacheKind ?? 'exact');
    void reply
      .header('x-dirouter-cache', cacheKind ?? 'exact')
      .header('x-dirouter-model', firstCandidate?.model.slug ?? cached.model);
    // A streaming client gets a real SSE replay, never a JSON body (card 13.1).
    // The cost of the answer, when the client asked for it (card 36.5): the cache share of the
    // sale price, the same call that fills the usage event below.
    const cachedCost = wantsCost(req)
      ? billRequest(firstCandidate?.model, cached.usage ?? ZERO_USAGE, {
          ok: true,
          cacheHit: true,
          priceMultiplier: key.priceMultiplier,
        }).chargeUsd
      : undefined;
    if (canonical.stream) {
      const includeUsage =
        api === 'anthropic.messages' ||
        cachedCost !== undefined ||
        (req.body as { stream_options?: { include_usage?: boolean } } | undefined)?.stream_options
          ?.include_usage === true;
      const encoder = streamEncoderFor(api, canonical, includeUsage);
      let body = '';
      for (const ev of replayEvents(cached)) body += encoder.push(ev);
      if (encoder.usage === undefined && cached.usage)
        body += encoder.push({ type: 'usage', usage: cached.usage });
      body += cachedCost === undefined ? encoder.end() : withStreamCost(encoder.end(), cachedCost);
      void reply
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-cache')
        .header('x-accel-buffering', 'no')
        .status(200)
        .send(body);
    } else {
      const encoded = encodeResponse(api, cached, canonical.model, canonical.tools);
      reply
        .status(200)
        .send(cachedCost === undefined ? encoded : withUsageCost(api, encoded, cachedCost));
    }
    // A replayed stream is kept as the one JSON answer it was built from, like a live stream.
    capture?.setResponse(encodeResponse(api, cached, canonical.model, canonical.tools), {
      streamed: canonical.stream,
      finishReason: cached.finishReason,
    });
    const cachedCharge = emitUsageEvent(deps, config, {
      clientRequestId: clientRequestIdOf(req.headers),
      attribution,
      api,
      requestId,
      key,
      canonical,
      started,
      candidate: firstCandidate,
      usage: cached.usage,
      usageEstimated: false,
      ok: true,
      httpStatus: 200,
      ttftMs: 0,
      errorCode: undefined,
      attempts: [],
      cacheHit: true,
      cacheKind,
      ...(policy ? { policy } : {}),
      ...(firstCandidate
        ? {
            metricProvider: firstCandidate.provider.slug,
            metricModel: firstCandidate.model.slug,
          }
        : {}),
    });
    // Cached answers cost nothing upstream but may be sold (sale.cacheMultiplier, card 19.4).
    settleWallet(cachedCharge.chargeUsd);
    finishSpan('ok', {
      'gateway.cache': cacheKind ?? 'exact',
      ...(firstCandidate
        ? { 'gen_ai.provider.name': genAiProviderName(firstCandidate.provider.type) }
        : {}),
      // A cache hit has no upstream span, so its usage (zero cost) is reported here.
      ...genAiResponseAttributes(cached, cached.usage),
    });
    return;
  }

  const queue = config.snapshot.settings.bulkhead;
  const queueOverrides = {
    ...(queue?.queueSize !== undefined ? { queueSize: queue.queueSize } : {}),
    ...(queue?.queueTimeoutMs !== undefined ? { queueTimeoutMs: queue.queueTimeoutMs } : {}),
  };
  // Key concurrency cap: if full, 429 immediately (after a short queue), without contacting upstream.
  const keyBulkhead = deps.bulkheads?.get(
    `key:${key.id}`,
    key.rateLimit?.maxConcurrency,
    queueOverrides,
  );
  const releaseKey = keyBulkhead ? await keyBulkhead.acquire(clientGone.signal) : () => undefined;
  if (!releaseKey) {
    admission.cancel();
    settleWallet('0');
    finishSpan('error', { 'gateway.error': 'concurrency' });
    if (clientGone.signal.aborted) {
      observeEarly(499);
      return;
    }
    deps.logger.info({ requestId, limit: keyBulkhead?.limit }, 'key concurrency limit');
    sendError(
      reply,
      api,
      new RateLimitError({
        message: `Too many concurrent requests for this key (limit ${String(keyBulkhead?.limit)})`,
        retryAfterMs: 1_000,
      }),
      requestId,
    );
    deps.metrics?.reject('concurrency', 'key');
    observeEarly(reply.statusCode);
    return;
  }
  let spent: Spent & { chargeUsd: string } = { tokens: 0, costUsd: '0', chargeUsd: '0' };
  if (canonical.stream) deps.metrics?.streamStarted();
  try {
    spent = await runRoute(
      api,
      req,
      reply,
      {
        ...deps,
        emitUsage: (event) => {
          observed = true;
          deps.emitUsage(event);
        },
      },
      {
        config,
        key,
        canonical,
        route,
        ...(byok ? { byok } : {}),
        requestId,
        started,
        clientGone,
        queueOverrides,
        ...(cacheBypass ? { cacheBypass: true } : {}),
        cacheDirectives,
        ...(cachePurgeSeq !== undefined ? { cachePurgeSeq } : {}),
        keepConversation,
        ...(sessionKey ? { sessionKey } : {}),
        ...(savedCompressedChars > 0
          ? { savedInputTokens: Math.round(savedCompressedChars / 4) }
          : {}),
        ...(routing ? { routing } : {}),
        attribution,
        ...(policy ? { policy } : {}),
        routeDecision: {
          ...routeDecisionOf(explanation),
          ...(contextOverflow ? { contextOverflow } : {}),
        },
        ...(explainAllowed ? { explanation } : {}),
        finishSpan,
        ...(span ? { span } : {}),
        ...(capture ? { capture } : {}),
      },
    );
  } finally {
    // Ends the span for every path that did not end it itself (upstream failure, a stream cut
    // after the first byte, an unexpected throw); ending twice is a no-op.
    finishSpan('error');
    if (canonical.stream) deps.metrics?.streamEnded();
    observeEarly(reply.raw.headersSent ? 200 : reply.statusCode);
    releaseKey();
    admission.finish(spent);
    settleWallet(spent.chargeUsd);
    // Shadow traffic (card 32.4): only now, with the answer (or the whole stream) already out,
    // and detached from this request; it never touches the limits, budget or wallet above.
    if (deps.shadow && config.snapshot.shadowPolicies.length > 0) {
      const shadowPolicy = shadowPolicyFor(config.snapshot, key, canonical.model);
      if (shadowPolicy) {
        const served = reply.getHeader('x-dirouter-model');
        deps.shadow.mirror(config, shadowPolicy, key, canonical, {
          requestId,
          model: typeof served === 'string' ? served : null,
          status: reply.statusCode,
          latencyMs: Date.now() - started,
          costUsd: spent.costUsd,
          // The request's own policy (its `provider` object) holds for the copy too.
          dataPolicy: requestRouting.dataPolicy,
        });
      }
    }
  }
}

/**
 * What the request log keeps of a route plan (card 32.5): the data policy and every target removed
 * while planning. Undefined when there is nothing to tell.
 */
function routeDecisionOf(e: RouteExplanation): RouteDecision {
  return {
    ...(e.suffixes ? { suffixes: e.suffixes } : {}),
    ...(e.models.length > 1 || e.models[0] !== e.requested ? { models: e.models } : {}),
    ...(e.rule ? { rule: e.rule } : {}),
    ...(e.dataPolicy ? { dataPolicy: e.dataPolicy } : {}),
    ...(e.preferences ? { preferences: e.preferences } : {}),
    candidates: e.candidates.map((c) => ({
      modelId: c.modelId,
      providerId: c.providerId,
      credentialId: c.credentialId,
      estimatedCostUsd: c.estimatedCostUsd,
    })),
    ...(e.skipped.length > 0 ? { skipped: e.skipped } : {}),
    ...(e.estimatedCostUsd ? { estimatedCostUsd: e.estimatedCostUsd } : {}),
  };
}

/** Response header with the routing explanation (card 32.7). */
const EXPLAIN_HEADER = 'x-dirouter-routing';

/**
 * The models that could actually serve the request, whatever its size (card 43.3): the same plan
 * the request will route on (enabled models and providers, closed breakers, usable credentials,
 * data policy and provider preferences), without the context filter and without moving a
 * round-robin combo on. With customer keys (BYOK) their targets count as well, whatever the
 * platform's own health. Duplicates are fine: only the largest window matters.
 */
function servableModels(
  config: LoadedConfig,
  key: VirtualKeyConfig,
  input: Omit<PlanInput, 'key' | 'resolve'>,
): ModelConfig[] {
  const models: ModelConfig[] = [];
  const planned = planRoute(config.router, { ...input, key, resolve: { peek: true } });
  if (!isPlanError(planned)) models.push(...planned.candidates.map((c) => c.model));
  if (hasCustomerKeys(config.snapshot, key)) {
    const own = planRoute(config.router, {
      ...input,
      key,
      resolve: { peek: true, ignoreHealth: true },
    });
    const byok = isPlanError(own) ? undefined : byokPlan(config.snapshot, key, own.candidates);
    if (byok) models.push(...byok.candidates.map((c) => c.model));
  }
  return models;
}

/** The client asks for the explanation with `x-dirouter-explain: 1` (or `true`). */
function wantsExplanation(headers: FastifyRequest['headers']): boolean {
  const value = headers['x-dirouter-explain'];
  return typeof value === 'string' && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
}

/**
 * `/v1/responses` previous_response_id state (card 11.2): best effort, 7 days, and bound to the
 * project so no other tenant can continue (or read back) the conversation. Callers skip it under
 * zero data retention and for `store: false`.
 */
function storeResponseState(
  deps: ProxyDeps,
  api: InboundApi,
  key: VirtualKeyConfig,
  canonical: CanonicalRequest,
  response: CanonicalResponse,
): void {
  if (api !== 'openai.responses' || !deps.stateRedis) return;
  void deps.stateRedis
    .set(
      `resp:resp_${response.id}`,
      JSON.stringify({
        organizationId: key.organizationId,
        projectId: key.projectId,
        messages: [...canonical.messages, { role: 'assistant', content: response.content }],
        model: response.model,
      }),
      'EX',
      7 * 24 * 3600,
    )
    .catch(() => undefined);
}

async function runRoute(
  api: InboundApi,
  req: FastifyRequest,
  reply: FastifyReply,
  deps: ProxyDeps,
  ctx: {
    config: LoadedConfig;
    key: VirtualKeyConfig;
    canonical: CanonicalRequest;
    route: ResolvedRoute;
    /** The customer's own provider keys for this route (BYOK, card 35.8). */
    byok?: ByokPlan;
    requestId: string;
    started: number;
    clientGone: AbortController;
    queueOverrides: { queueSize?: number; queueTimeoutMs?: number };
    sessionKey?: string;
    savedInputTokens?: number;
    cacheBypass?: boolean;
    /** The client's cache directives (card 43.1). */
    cacheDirectives?: CacheDirectives;
    /** The purge sequence noted before the provider call (card 43.1). */
    cachePurgeSeq?: number;
    /** Whether `/v1/responses` may keep this turn for `previous_response_id` (no ZDR, no `store: false`). */
    keepConversation: boolean;
    /** How an `auto*` alias was resolved (card 20.4). */
    routing?: UsageEvent['routing'];
    /** End user and cost attribution (cards 33.2 and 33.4). */
    attribution?: Attribution;
    /** What the organization's routing policies did (sprint 5). */
    policy?: UsageEvent['policy'];
    /** How the route was planned (cards 32.5 and 32.7), for the request log. */
    routeDecision?: RouteDecision | undefined;
    /** Set when the client may and did ask for the routing explanation (card 32.7). */
    explanation?: RouteExplanation;
    finishSpan: (status: 'ok' | 'error', extra?: Attributes) => void;
    /** Request span; every upstream attempt becomes a child of it. */
    span?: TraceSpan;
    /** Request body capture (card 24.1); a stream's answer is handed over here. */
    capture?: BodyCapture;
  },
): Promise<Spent & { chargeUsd: string }> {
  const { config, key, canonical, route, requestId, started, clientGone } = ctx;
  // Namespace and TTL of the answer in the exact cache (card 43.1).
  const cacheNamespace = ctx.cacheDirectives?.namespace ?? '';
  // A forced refresh replaces an entry other replicas may hold in memory (card 43.1).
  const refresh = ctx.cacheDirectives?.mode === 'refresh';
  const cacheTtl = { ttlSeconds: ctx.cacheDirectives?.ttlSeconds };

  const settings = config.snapshot.settings;
  const repairKinds = repairKindsFor(req.headers, key);
  const aliasPolicy = aliasPolicyFor(config.snapshot, key, route.requested);
  const dropParams = dropParamsFor(req.headers, req.body, key);
  const retry = route.combo?.retry ?? settings.defaultRetry;
  const baseTimeouts = mergeTimeouts(settings.defaultTimeouts, route.combo?.timeouts);
  // The client asked for the cost of the request in its answer (card 36.5).
  const wantCost = wantsCost(req);
  // The fee share when the customer's own key serves the request (BYOK, card 35.8).
  const byokFee = (candidate: Candidate | undefined) =>
    byokKeyOf(candidate) ? ctx.byok?.feePercent : undefined;
  const includeUsage =
    api === 'anthropic.messages' ||
    wantCost ||
    (req.body as { stream_options?: { include_usage?: boolean } } | undefined)?.stream_options
      ?.include_usage === true;

  // Attempts finished so far, for the explanation header of a stream (card 32.7): a stream sends
  // its headers when it starts, before the executor's own record is complete.
  const tried: ExplainAttempt[] = [];
  const explainHeaders = (candidate: Candidate): Record<string, string> =>
    ctx.explanation
      ? {
          [EXPLAIN_HEADER]: encodeExplanation(
            withAttempts(ctx.explanation, [
              ...tried,
              {
                modelId: candidate.model.id,
                providerId: candidate.provider.id,
                credentialId: candidate.credential.id,
                outcome: 'streaming',
                latencyMs: Date.now() - started,
              },
            ]),
          ),
        }
      : {};

  // One client span per upstream attempt (retry, fallback or hedge), with its own traceparent.
  const attempt = async (
    candidate: Candidate,
    signal: AbortSignal,
    _attempt?: number,
    claim?: () => boolean,
  ): Promise<AttemptResult<Outcome>> => {
    // A GenAI inference CLIENT span (card 24.3): `{operation} {upstream model}`.
    const attemptSpan = ctx.span?.child(
      'gateway.upstream',
      {
        'gateway.provider': candidate.provider.slug,
        'gateway.resolved_model': candidate.model.slug,
        'gateway.credential': candidate.credential.id,
        ...genAiRequestAttributes(api, canonical),
        'gen_ai.request.model': candidate.model.upstreamModel,
        'gen_ai.provider.name': genAiProviderName(candidate.provider.type),
        ...serverAttributes(candidate.provider.baseUrl),
      },
      `${genAiOperation(api)} ${candidate.model.upstreamModel}`,
    );
    const attemptStarted = Date.now();
    try {
      const result = await attemptOnce(candidate, signal, attemptSpan?.traceparent, claim);
      if (ctx.explanation)
        tried.push({
          modelId: candidate.model.id,
          providerId: candidate.provider.id,
          credentialId: candidate.credential.id,
          outcome: result.ok ? 'success' : 'error',
          ...(!result.ok && result.error.status !== undefined
            ? { status: result.error.status }
            : {}),
          ...(!result.ok ? { errorClass: result.error.class } : {}),
          latencyMs: Date.now() - attemptStarted,
        });
      attemptSpan?.end(
        result.ok ? 'ok' : 'error',
        result.ok
          ? result.value.kind === 'json'
            ? genAiResponseAttributes(result.value.response, result.value.response.usage)
            : genAiResponseAttributes(
                result.value.result.assembled,
                result.value.result.usage,
                candidate.model.upstreamModel,
              )
          : { 'gateway.error_class': result.error.class },
      );
      return result;
    } catch (error) {
      attemptSpan?.end('error');
      throw error;
    }
  };

  const attemptOnce = async (
    candidate: Candidate,
    signal: AbortSignal,
    traceparent: string | undefined,
    claim: (() => boolean) | undefined,
  ): Promise<AttemptResult<Outcome>> => {
    const adapter = adapterForProvider(candidate.provider);
    const timeouts = mergeTimeouts(baseTimeouts, candidate.provider.timeouts);
    let apiKey: string;
    try {
      apiKey = config.secret(candidate.credential.id, candidate.credential.secret);
    } catch {
      return {
        ok: false,
        error: {
          class: 'auth',
          retryable: false,
          fallbackAllowed: true,
          credentialAction: 'disable',
          message: 'credential cannot be decrypted with MASTER_KEY',
        },
      };
    }
    const proxyUrl = outboundProxyFor(candidate, settings.proxy?.url);
    try {
      apiKey = await resolveCredentialKey(candidate.provider, candidate.credential, apiKey, {
        signal,
        proxyUrl,
      });
    } catch (error) {
      deps.logger.warn(
        {
          requestId,
          provider: candidate.provider.slug,
          credential: candidate.credential.id,
          error: (error as Error).message,
        },
        'credential token refresh failed',
      );
      return { ok: false, error: tokenFailure(error) };
    }
    let up;
    // The request as shaped, before provider context editing was added (card 43.2).
    let uneditedRequest: CanonicalRequest | undefined;
    const buildUpstream = (request: CanonicalRequest) =>
      adapter.buildRequest({
        provider: candidate.provider,
        model: candidate.model,
        apiKey,
        request,
        credentialHeaders: candidate.credential.headers,
        clientHeaders: {
          'anthropic-beta':
            typeof req.headers['anthropic-beta'] === 'string'
              ? req.headers['anthropic-beta']
              : undefined,
        },
        onDrop: dropReporterFor(candidate, dropParams, deps, requestId),
      });
    try {
      // Model and alias policy (epic 31); a refused parameter is a 400 like refused content.
      const shaped = shapeForCandidate(
        canonical,
        candidate,
        aliasPolicy,
        deps,
        requestId,
        dropParams,
      );
      if (shaped.paramsHeader) void reply.header(PARAMS_HEADER, shaped.paramsHeader);
      // Provider context editing from the key's agent profile (card 43.2).
      const editing = withContextEditing(shaped.request, key, candidate);
      up = buildUpstream(editing?.request ?? shaped.request);
      if (editing) {
        up = { ...up, headers: withBeta(up.headers, editing.beta) };
        uneditedRequest = shaped.request;
      }
    } catch (error) {
      // Content this provider cannot carry (card 27.2): a clear 400, never a silent drop.
      if (error instanceof UnsupportedContentError)
        return {
          ok: false,
          error: classified('bad_request', { status: 400, message: error.message }),
        };
      // A request the adapter cannot build (a failing plugin, say) is a fault of this target, not
      // of the client: it counts as a server error, so the request falls back to the next target.
      deps.logger.warn(
        { requestId, provider: candidate.provider.slug, error: (error as Error).message },
        'provider request could not be built',
      );
      return {
        ok: false,
        error: {
          class: 'server',
          retryable: false,
          fallbackAllowed: true,
          message: (error as Error).message,
        },
      };
    }

    let call;
    const send = (request: typeof up) =>
      callUpstream(
        candidate.provider,
        traceparent ? { ...request, headers: { ...request.headers, traceparent } } : request,
        timeouts,
        signal,
        canonical.stream,
        proxyUrl,
      );
    try {
      call = await send(up);
      // The provider refused the context editing the gateway added (card 43.2): the request is
      // sent once more without it, exactly as it would have gone otherwise. A 400 about anything
      // else is the request's own error and is returned as it is.
      if (uneditedRequest && call.response.status === 400) {
        const refusal = await readErrorBody(call.response);
        call.done();
        if (!refusesContextEditing(refusal))
          return {
            ok: false,
            error: adapter.classifyError({
              status: 400,
              headers: call.response.headers,
              body: refusal,
            }),
          };
        deps.logger.info(
          { requestId, provider: candidate.provider.slug, refusal: refusal.slice(0, 500) },
          'provider refused context editing; retrying without it',
        );
        call = await send(buildUpstream(uneditedRequest));
      }
    } catch (error) {
      return { ok: false, error: classifyNetworkError(error, error instanceof UpstreamTimeout) };
    }

    try {
      const { response } = call;
      if (!response.ok) {
        return {
          ok: false,
          error: adapter.classifyError({
            status: response.status,
            headers: response.headers,
            body: await readErrorBody(response),
          }),
        };
      }
      if (!canonical.stream) {
        const json: unknown = await response.json();
        const parsed = repairAnswer(
          adapter.parseResponse(json, candidate.model.upstreamModel),
          canonical,
          repairKinds,
          deps,
          requestId,
        );
        // No usage from the provider: estimate with the tokenizer so both the client and the usage event get a number.
        const usage = parsed.usage ?? estimateUsage(canonical, parsed.content);
        return {
          ok: true,
          value: {
            kind: 'json',
            response: { ...parsed, usage },
            usageEstimated: parsed.usage === undefined,
          },
        };
      }
      const streamPolicies = policiesFor(config.snapshot.guardrails, key);
      const streamGuardContext = guardContext(req, deps, requestId, key, streamPolicies);
      return await pipeStream(
        api,
        canonical,
        candidate,
        adapter.createStreamDecoder(candidate.model.upstreamModel),
        call,
        reply,
        {
          includeUsage,
          ...(wantCost
            ? {
                cost: (usage: CanonicalUsage, serviceTier: string | undefined) =>
                  billRequest(candidate.model, usage, {
                    ok: true,
                    serviceTier,
                    priceMultiplier: key.priceMultiplier,
                    byokFeePercent: byokFee(candidate),
                  }).chargeUsd,
              }
            : {}),
          started,
          requestId,
          heartbeatMs: deps.heartbeatMs ?? 15_000,
          draining: () => deps.lifecycle?.draining === true,
          shuttingDown: () => deps.lifecycle?.signal.aborted === true,
          guardrails: streamPolicies,
          judge: (policies, text) =>
            externalVerdicts(req, deps, policies, 'response', text, {
              organizationId: key.organizationId,
              projectId: key.projectId,
              virtualKeyId: key.id,
            }),
          onGuardrails: (result) => {
            reportStage(streamGuardContext, 'response', result);
          },
          // Tool calls are held until complete and checked (card 39.3).
          toolGuard: StreamToolCallGuard.for(streamGuardContext),
          ...(claim ? { claim } : {}),
          extraHeaders: () => ({
            ...explainHeaders(candidate),
            ...(byokKeyOf(candidate) ? { [BYOK_HEADER]: 'true' } : {}),
          }),
        },
      );
    } catch (error) {
      if (error instanceof CommittedFailure)
        return { ok: false, committed: true, error: error.classified };
      return {
        ok: false,
        error: classifyNetworkError(error, call.signal.reason instanceof UpstreamTimeout),
      };
    } finally {
      call.done();
    }
  };

  const hedging = route.combo?.hedging;
  const hedged = hedging?.enabled === true && route.candidates.length > 1;
  let hedgeBudget: HedgeBudget | undefined;
  if (hedging && hedged && deps.hedgeBudgets) {
    const budgetKey = `${String(hedging.maxRatio)}:${String(hedging.windowMs)}`;
    hedgeBudget = deps.hedgeBudgets.get(budgetKey);
    if (!hedgeBudget) {
      hedgeBudget = new HedgeBudget({ ratio: hedging.maxRatio, windowMs: hedging.windowMs });
      deps.hedgeBudgets.set(budgetKey, hedgeBudget);
    }
    hedgeBudget.recordRequest();
  }
  // Hedged attempts run in parallel against one client response. The first attempt that is about
  // to write claims it (a JSON answer is only written after the race, so this matters for
  // streams); every other attempt is aborted and no new one starts.
  let hedgeWinner: symbol | undefined;
  const hedgeLive = new Map<symbol, AbortController>();
  const admit = deps.bulkheads ? admitProvider(deps.bulkheads, ctx.queueOverrides) : undefined;
  const hedgedAttempt = async (
    candidate: Candidate,
    signal: AbortSignal,
  ): Promise<AttemptResult<Outcome>> => {
    const token = Symbol('hedge');
    const own = new AbortController();
    const onAbort = () => {
      own.abort(signal.reason);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    hedgeLive.set(token, own);
    // Provider concurrency caps apply to hedged attempts like to any other attempt.
    const admission = admit ? await admit(candidate, own.signal) : undefined;
    try {
      if (admission && !admission.ok) return { ok: false, error: admission.error };
      const result = await attempt(candidate, own.signal, 1, () => {
        if (hedgeWinner !== undefined) return hedgeWinner === token;
        hedgeWinner = token;
        for (const [other, controller] of hedgeLive)
          if (other !== token) controller.abort(new Error('superseded by another hedged attempt'));
        return true;
      });
      // An attempt that lost the race says nothing about the provider's health.
      const lost = hedgeWinner !== undefined && hedgeWinner !== token;
      const health = deps.store.healthRegistry;
      if (!lost && !signal.aborted) {
        const target = {
          providerId: candidate.provider.id,
          modelId: candidate.model.id,
          credentialId: candidate.credential.id,
        };
        health.providerBreaker(candidate.provider.id).begin();
        health.modelBreaker(candidate.model.id).begin();
        if (result.ok) health.recordSuccess(target);
        else health.recordFailure(target, result.error);
      }
      return result;
    } finally {
      signal.removeEventListener('abort', onAbort);
      hedgeLive.delete(token);
      if (admission?.ok) admission.release();
    }
  };
  const runPlatform = () =>
    hedging && hedged
      ? executeWithHedging(route.candidates, hedgedAttempt, {
          afterMs: hedging.afterMs,
          maxParallel: hedging.maxParallel,
          deadline: started + baseTimeouts.totalMs,
          signal: clientGone.signal,
          claimed: () => hedgeWinner !== undefined,
          ...(hedgeBudget ? { budget: hedgeBudget } : {}),
        })
      : executeWithFallback(route.candidates, attempt, {
          retry,
          fallbackOn: route.fallbackOn,
          deadline: started + baseTimeouts.totalMs,
          budget: deps.budget,
          health: deps.store.healthRegistry,
          signal: clientGone.signal,
          ...(admit ? { admit } : {}),
        });
  // The customer's own keys first (BYOK, card 35.8). They run without the platform's health
  // registry and provider concurrency slots: a customer's key says nothing about the platform's
  // capacity and does not use it. The platform route follows only when the keys allow fallback.
  const result = await executeWithByok(
    ctx.byok,
    (candidates) =>
      executeWithFallback(candidates, attempt, {
        retry,
        fallbackOn: BYOK_FALLBACK_ON,
        deadline: started + baseTimeouts.totalMs,
        budget: deps.budget,
        signal: clientGone.signal,
      }),
    runPlatform,
  );
  // Each provider/model attempt has its own; the final request attribution comes from the event.
  for (const item of result.attempts) {
    if (item.outcome === 'skipped') continue;
    const provider = config.router.index.providersById.get(item.providerId);
    const model = config.router.index.modelsById.get(item.modelId);
    deps.metrics?.observeAttempt({
      provider: provider?.slug ?? item.providerId,
      model: model?.slug ?? item.modelId,
      outcome: item.outcome,
      latencyMs: item.latencyMs,
    });
    // GenAI client metrics (card 24.3): every upstream call, with tokens on the one that answered.
    const answered =
      result.ok && item.outcome === 'success' && item.modelId === result.candidate.model.id;
    const usage = answered
      ? result.value.kind === 'json'
        ? result.value.response.usage
        : result.value.result.usage
      : undefined;
    deps.metrics?.observeGenAi({
      operation: genAiOperation(api),
      provider: provider ? genAiProviderName(provider.type) : item.providerId,
      requestModel: model?.upstreamModel ?? item.modelId,
      responseModel:
        answered && result.value.kind === 'json' ? result.value.response.model : undefined,
      durationMs: item.latencyMs,
      errorType: item.outcome === 'success' ? undefined : (item.errorClass ?? item.outcome),
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
    });
  }

  // The explanation with every attempt (card 32.7), for JSON answers and errors; a stream already
  // sent its own when it started.
  if (ctx.explanation && !reply.raw.headersSent)
    void reply.header(
      EXPLAIN_HEADER,
      encodeExplanation(withAttempts(ctx.explanation, result.attempts)),
    );

  const rememberResponse = (response: CanonicalResponse) => {
    if (ctx.keepConversation) storeResponseState(deps, api, key, canonical, response);
  };
  const candidate = result.candidate;
  // The provider answered (and is billed) but a response guardrail withheld the answer.
  let blockedByGuardrail = false;
  if (result.ok) {
    const outcome = result.value;
    void reply
      .header('x-dirouter-model', result.candidate.model.slug)
      .header('x-dirouter-provider', result.candidate.provider.slug)
      .header('x-dirouter-attempts', String(result.attempts.length));
    if (byokKeyOf(result.candidate) && !reply.raw.headersSent)
      void reply.header(BYOK_HEADER, 'true');
    if (outcome.kind === 'json') {
      ctx.capture?.setFinishReason(outcome.response.finishReason);
      // Response guardrails (stage=response) run on the canonical answer before it is encoded.
      // The answer, then the arguments of the tool calls it asks for (card 39.3).
      const policies = policiesFor(config.snapshot.guardrails, key);
      const guard = policies.length
        ? await guardChatResponse(
            guardContext(req, deps, requestId, key, policies),
            outcome.response,
          )
        : undefined;
      if (guard?.blocked) {
        sendError(
          reply,
          api,
          new DiRouterError('invalid_request', {
            message: guard.blocked.message,
            status: 400,
          }),
          requestId,
        );
        ctx.finishSpan('error', { 'gateway.guardrail': guard.blocked.policy.type });
        deps.metrics?.reject('guardrail', guard.blocked.policy.type);
        blockedByGuardrail = true;
      } else {
        // Exact cache store (card 13.1) only for deterministic, non-streaming responses.
        const cacheSettings = config.snapshot.settings.cache;
        // `/v1/responses` previous_response_id state (card 11.2); best effort, 7 days.
        rememberResponse(outcome.response);
        if (
          !ctx.cacheBypass &&
          cacheSettings?.exact?.enabled &&
          isCacheable(canonical, cacheSettings) &&
          deps.cache
        ) {
          const cacheKey = cacheKeyFor(key, canonical, result.candidate.model.id, cacheNamespace);
          const ttl = effectiveTtlSeconds(cacheSettings.exact.ttlSeconds, cacheTtl, key);
          if (ttl > 0)
            void deps.cache.set(cacheKey, outcome.response, ttl, {
              refresh,
              purgeSeq: ctx.cachePurgeSeq,
            });
        }
        const semantic = semanticSettingsFor(cacheSettings, key.projectId);
        if (
          semantic &&
          deps.semanticCache &&
          !ctx.cacheBypass &&
          cacheNamespace === '' &&
          !canonical.stream &&
          isSemanticCacheable(canonical) &&
          // The client's TTL and the organization's cap hold here too (card 43.1).
          effectiveTtlSeconds(semantic.ttlSeconds, cacheTtl, key) > 0
        )
          void deps.semanticCache.store({
            organizationId: key.organizationId,
            projectId: key.projectId,
            ...(semantic.embeddingModel ? { embeddingModel: semantic.embeddingModel } : {}),
            modelId: result.candidate.model.id,
            model: canonical.model,
            text: semanticText(canonical),
            response: outcome.response,
            ttlSeconds: effectiveTtlSeconds(semantic.ttlSeconds, cacheTtl, key),
          });
        const encoded = encodeResponse(api, outcome.response, canonical.model, canonical.tools);
        reply.status(200).send(
          wantCost
            ? withUsageCost(
                api,
                encoded,
                billRequest(result.candidate.model, outcome.response.usage, {
                  ok: true,
                  serviceTier: outcome.response.serviceTier,
                  priceMultiplier: key.priceMultiplier,
                  byokFeePercent: byokFee(result.candidate),
                }).chargeUsd,
              )
            : encoded,
        );
        ctx.finishSpan('ok', {
          'gateway.provider': result.candidate.provider.slug,
          'gateway.resolved_model': result.candidate.model.slug,
          'gateway.attempts': result.attempts.length,
          'gen_ai.provider.name': genAiProviderName(result.candidate.provider.type),
          'gen_ai.response.model': outcome.response.model,
          'gen_ai.response.finish_reasons': [outcome.response.finishReason],
        });
      }
    } else {
      // A cleanly finished stream populates the exact cache too, so agent clients (which always
      // stream) get hits; the entry is replayed in whichever format the next client uses.
      const streamCache = config.snapshot.settings.cache;
      if (outcome.result.conversation) rememberResponse(outcome.result.conversation);
      // The streamed answer is stored as the one JSON answer it adds up to (card 24.1).
      const assembled = outcome.result.assembled;
      if (assembled)
        ctx.capture?.setResponse(encodeResponse(api, assembled, canonical.model, canonical.tools), {
          streamed: true,
          finishReason: assembled.finishReason,
        });
      if (
        outcome.result.response &&
        !ctx.cacheBypass &&
        streamCache?.exact?.enabled &&
        isCacheable(canonical, streamCache) &&
        outcome.result.usage.outputTokens <= streamCache.exact.maxOutputTokens &&
        deps.cache &&
        effectiveTtlSeconds(streamCache.exact.ttlSeconds, cacheTtl, key) > 0
      ) {
        void deps.cache.set(
          cacheKeyFor(key, canonical, result.candidate.model.id, cacheNamespace),
          outcome.result.response,
          effectiveTtlSeconds(streamCache.exact.ttlSeconds, cacheTtl, key),
          { refresh, purgeSeq: ctx.cachePurgeSeq },
        );
      }
      ctx.finishSpan('ok', {
        'gateway.provider': result.candidate.provider.slug,
        'gateway.resolved_model': result.candidate.model.slug,
        'gateway.attempts': result.attempts.length,
        'gen_ai.provider.name': genAiProviderName(result.candidate.provider.type),
        'gen_ai.response.model': assembled?.model ?? result.candidate.model.upstreamModel,
        ...(assembled ? { 'gen_ai.response.finish_reasons': [assembled.finishReason] } : {}),
      });
    }
    // Routing statistics (cards 12.1 and 12.4): EWMA latency, recent volume and session pinning.
    // A customer's own key (BYOK, card 35.8) is another account, maybe another endpoint: its
    // latency and volume say nothing about the platform's capacity and stay out of the shared
    // statistics every organization's routing reads.
    const customerKey = byokKeyOf(result.candidate);
    if (!customerKey) {
      config.router.stats.recordRequest(result.candidate.model.id);
      config.router.stats.recordLatency(
        result.candidate.model.id,
        outcome.kind === 'json' ? Date.now() - started : outcome.result.ttftMs,
      );
      // Live generation speed per model and provider (card 32.1): output tokens over the time
      // spent generating them (after the first token for a stream).
      const answered = result.attempts.findLast((a) => a.outcome === 'success');
      config.router.stats.recordThroughput(
        result.candidate.model.id,
        outcome.kind === 'json'
          ? outcome.response.usage.outputTokens
          : outcome.result.usage.outputTokens,
        outcome.kind === 'json'
          ? (answered?.latencyMs ?? Date.now() - started)
          : Date.now() - started - outcome.result.ttftMs,
      );
    }
    // The session key carries the virtual key, so a pin never crosses organizations. A session a
    // customer key served is pinned to the model only: the customer key's id is no platform
    // credential.
    if (route.combo?.sticky && ctx.sessionKey)
      config.router.pinSession(
        route.combo.id,
        ctx.sessionKey,
        result.candidate.model.id,
        customerKey ? undefined : result.candidate.credential.id,
      );
  } else if (!reply.raw.headersSent && deps.lifecycle?.signal.aborted) {
    sendError(
      reply,
      api,
      new DiRouterError('service_unavailable', { message: 'Gateway is shutting down, retry' }),
      requestId,
    );
  } else if (!reply.raw.headersSent && result.reason !== 'aborted') {
    deps.logger.warn(
      { requestId, reason: result.reason, error: result.error, attempts: result.attempts.length },
      'request failed upstream',
    );
    sendError(reply, api, toClientError(result.error, result.reason), requestId);
  }

  // Usage event: we never wait for it on the response path.
  const usage = result.ok
    ? result.value.kind === 'json'
      ? result.value.response.usage
      : result.value.result.usage
    : undefined;
  const usageEstimated = result.ok
    ? result.value.kind === 'json'
      ? result.value.usageEstimated
      : result.value.result.usageEstimated
    : false;
  const resolvedModel = candidate && config.router.index.modelsById.get(candidate.model.id);
  const resolvedProvider =
    candidate && config.router.index.providersById.get(candidate.provider.id);
  const { costUsd, chargeUsd } = emitUsageEvent(deps, config, {
    clientRequestId: clientRequestIdOf(req.headers),
    ...(ctx.attribution ? { attribution: ctx.attribution } : {}),
    api,
    requestId,
    key,
    canonical,
    started,
    candidate,
    usage,
    usageEstimated,
    ok: result.ok && !blockedByGuardrail,
    httpStatus: result.ok && !blockedByGuardrail ? 200 : reply.statusCode,
    ttftMs: result.ok && result.value.kind === 'stream' ? result.value.result.ttftMs : undefined,
    errorCode: blockedByGuardrail
      ? 'content_filter'
      : result.ok
        ? undefined
        : (result.error?.class ?? result.reason),
    attempts: result.attempts,
    metricProvider: resolvedProvider?.slug ?? candidate?.provider.slug,
    metricModel: resolvedModel?.slug ?? candidate?.model.slug,
    savedInputTokens: ctx.savedInputTokens ?? 0,
    ...(ctx.routing ? { routing: ctx.routing } : {}),
    ...(ctx.policy ? { policy: ctx.policy } : {}),
    ...(ctx.routeDecision ? { routeDecision: ctx.routeDecision } : {}),
    // Only the tier the provider says it used (card 31.5): one that ignores `service_tier` (most
    // OpenAI-compatible providers) is billed at the standard price, never at the requested tier.
    serviceTier: result.ok
      ? result.value.kind === 'json'
        ? result.value.response.serviceTier
        : result.value.result.serviceTier
      : undefined,
    hedgeAttempts: result.ok ? ((result as { hedgeAttempts?: number }).hedgeAttempts ?? 0) : 0,
    ...(result.ok && byokFee(result.candidate) !== undefined
      ? {
          byok: {
            keyId: result.candidate.credential.id,
            feePercent: byokFee(result.candidate) ?? '0',
          },
        }
      : {}),
  });
  return {
    tokens: usage ? usage.inputTokens + usage.outputTokens : 0,
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    costUsd,
    chargeUsd,
    candidate: result.ok ? result.candidate : undefined,
  };
}

/** Each provider's bulkhead: if full, move to the next candidate (or 429 if no candidates remain). */
function admitProvider(
  bulkheads: BulkheadRegistry,
  overrides: { queueSize?: number; queueTimeoutMs?: number },
) {
  return async (candidate: Candidate, signal: AbortSignal | undefined) => {
    const bulkhead = bulkheads.get(
      `provider:${candidate.provider.id}`,
      candidate.provider.maxConcurrency,
      overrides,
    );
    if (!bulkhead) return { ok: true as const, release: () => undefined };
    const release = await bulkhead.acquire(signal);
    if (release) return { ok: true as const, release };
    return {
      ok: false as const,
      error: classified('rate_limit', {
        message: `Provider '${candidate.provider.slug}' is at its concurrency limit (${String(bulkhead.limit)})`,
        retryAfterMs: 1_000,
      }),
    };
  };
}

class CommittedFailure extends Error {
  constructor(readonly classified: ClassifiedError) {
    super(classified.message);
  }
}

async function pipeStream(
  api: InboundApi,
  canonical: CanonicalRequest,
  candidate: Candidate,
  decoder: ReturnType<ReturnType<typeof adapterForProvider>['createStreamDecoder']>,
  call: Awaited<ReturnType<typeof callUpstream>>,
  reply: FastifyReply,
  opts: {
    includeUsage: boolean;
    /** What the caller is charged for this usage; set when the client asked for it (card 36.5). */
    cost?: (usage: CanonicalUsage, serviceTier: string | undefined) => string;
    started: number;
    requestId: string;
    heartbeatMs: number;
    draining: () => boolean;
    shuttingDown: () => boolean;
    /** Headers added when the stream starts (the routing explanation, card 32.7). */
    extraHeaders?: () => Record<string, string>;
    guardrails?: readonly GuardrailPolicy[];
    /** Makes the model calls of moderation and classifier policies on the held answer. */
    judge?: (
      policies: readonly GuardrailPolicy[],
      text: string,
    ) => Promise<ReadonlyMap<string, ExternalVerdict>>;
    /** Called once the stream ends with the response guardrail hits and unknown policies. */
    onGuardrails?: (result: {
      hits: readonly GuardrailHit[];
      unknown: readonly GuardrailPolicy[];
    }) => void;
    /** Holds each tool call until it is complete and checks its arguments (card 39.3). */
    toolGuard?: StreamToolCallGuard | undefined;
    /** Hedging: claims the client response for this attempt; false when another one owns it. */
    claim?: () => boolean;
  },
): Promise<AttemptResult<Outcome>> {
  const encoder = streamEncoderFor(api, canonical, opts.includeUsage);
  const streamGuard = new StreamGuardrailBuffer(opts.guardrails ?? []);
  const parser = new SseParser();
  const raw = reply.raw;
  // Kept in state because it is changed inside the commit closure.
  const state = { committed: false, ttftMs: 0 };
  // Output text for estimating usage when upstream does not send it.
  const output: string[] = [];
  // Rebuilds the full response so a clean stream can be cached and replayed (card 13.1).
  const assembler = new StreamAssembler();
  const collect = (ev: CanonicalStreamEvent) => {
    assembler.push(ev);
    if (ev.type === 'text_delta') output.push(ev.text);
    else if (ev.type === 'reasoning_delta' && ev.text) output.push(ev.text);
    else if (ev.type === 'tool_call_start') output.push(ev.name, ' ');
    else if (ev.type === 'tool_call_delta') output.push(ev.argumentsDelta);
  };
  let heartbeat: NodeJS.Timeout | undefined;
  let lastTextIndex = 0;

  const write = async (text: string) => {
    if (text === '' || raw.destroyed) return;
    if (!raw.write(text)) await new Promise<void>((resolve) => raw.once('drain', resolve));
  };
  const commit = () => {
    // Hedged requests: only one attempt may write to the client; a loser stops here, before a
    // single byte is sent, and is reported as an ordinary (uncommitted) failure.
    if (opts.claim && !opts.claim()) throw new Error('superseded by another hedged attempt');
    state.committed = true;
    state.ttftMs = Date.now() - opts.started;
    reply.hijack();
    // Global headers (x-request-id, x-dirouter-instance) must also remain in the stream.
    const base = Object.fromEntries(
      Object.entries(reply.getHeaders()).filter(
        (e): e is [string, string | number | string[]] => e[1] !== undefined,
      ),
    );
    raw.writeHead(200, {
      ...base,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: opts.draining() ? 'close' : 'keep-alive',
      'x-accel-buffering': 'no',
      // The client's own id when it sent one (request-id.ts), set with the request's headers.
      'x-request-id': base['x-request-id'] ?? opts.requestId,
      'x-dirouter-model': candidate.model.slug,
      'x-dirouter-provider': candidate.provider.slug,
      ...opts.extraHeaders?.(),
    });
    heartbeat = setInterval(() => {
      void write(encoder instanceof AnthropicStreamEncoder ? encoder.ping() : SSE_HEARTBEAT);
    }, opts.heartbeatMs);
    heartbeat.unref();
  };

  const blockStream = async (message: string): Promise<never> => {
    if (!state.committed) commit();
    await write(encoder.push({ type: 'error', code: 'content_filter', message }));
    raw.end();
    throw new CommittedFailure({
      class: 'content_filter',
      retryable: false,
      fallbackAllowed: false,
      message,
    });
  };
  // Releases the text the stream guardrail is still holding back. It runs before every non-text
  // event: once a block is closed or the finish event is out, the client formats have no place
  // left for that text (an Anthropic block cannot be reopened, OpenAI already sent finish_reason).
  const releaseHeld = async (final = false) => {
    if (!streamGuard.active) return;
    const pending = streamGuard.pendingJudgement(final);
    if (pending && opts.judge)
      streamGuard.setVerdicts(await opts.judge(pending.policies, pending.text));
    const tail = streamGuard.finish(final);
    if (tail.blocked) await blockStream(tail.blocked);
    if (tail.text === '') return;
    if (!state.committed) commit();
    streamGuard.observe(tail.text);
    await write(encoder.push({ type: 'text_delta', index: lastTextIndex, text: tail.text }));
  };
  // A blocking policy that judges the whole answer (json_schema, moderation, a classifier):
  // every event is held, not only text, and replayed in order once the full answer passed.
  // Releasing anything earlier would let text in a later block (Anthropic citations, text after a
  // tool call) reach the client without the verdict.
  const holdWhole = streamGuard.holdsWholeAnswer;
  const held: CanonicalStreamEvent[] = [];
  let heldChars = 0;
  const emit = async (ev: CanonicalStreamEvent) => {
    if (!state.committed) commit();
    collect(ev);
    if (ev.type === 'text_delta') streamGuard.observe(ev.text);
    await write(encoder.push(ev));
  };
  const replayHeld = async () => {
    // The chunk policies (redaction, secrets) run first, one text block at a time, so the calls
    // below (webhooks, services, judges) only ever see the text they left (cards 39.1 to 39.5).
    const guarded: CanonicalStreamEvent[] = [];
    for (let i = 0; i < held.length;) {
      const ev = held[i];
      if (!ev) break;
      if (ev.type !== 'text_delta') {
        guarded.push(ev);
        i++;
        continue;
      }
      let block = '';
      let j = i;
      for (
        let next = held[j];
        next?.type === 'text_delta' && next.index === ev.index;
        next = held[++j]
      )
        block += next.text;
      const checked = streamGuard.guardBlock(block);
      if (checked.blocked) await blockStream(checked.blocked);
      guarded.push({ type: 'text_delta', index: ev.index, text: checked.text });
      i = j;
    }
    held.length = 0;
    const text = guarded.map((ev) => (ev.type === 'text_delta' ? ev.text : '')).join('');
    const external = streamGuard.externalPolicies;
    if (external.length > 0 && opts.judge && text.length <= MAX_HELD_ANSWER)
      streamGuard.setVerdicts(await opts.judge(external, text));
    const verdict = streamGuard.judgeWhole(text);
    if (verdict.blocked) await blockStream(verdict.blocked);
    if (verdict.replaced !== undefined) {
      // A webhook or a service rewrote the answer (cards 39.1 and 39.2): its text goes out once,
      // in place of the first text block, and the other events keep their order.
      let sent = false;
      for (const ev of guarded) {
        if (ev.type !== 'text_delta') await emit(ev);
        else if (!sent) {
          sent = true;
          const replaced = streamGuard.guardBlock(verdict.replaced);
          if (replaced.blocked) await blockStream(replaced.blocked);
          if (replaced.text !== '')
            await emit({ type: 'text_delta', index: ev.index, text: replaced.text });
        }
      }
      return;
    }
    for (const ev of guarded) if (ev.type !== 'text_delta' || ev.text !== '') await emit(ev);
  };
  /**
   * Forwards one canonical event; returns the error when upstream failed before any byte was sent.
   * A tool call goes through the tool guard first (card 39.3), which holds it until it is complete.
   */
  const forward = async (ev: CanonicalStreamEvent): Promise<ClassifiedError | undefined> => {
    const toolGuard = opts.toolGuard;
    if (!toolGuard?.handles(ev)) return forwardEvent(ev);
    const guarded = await toolGuard.push(ev);
    if (guarded.blocked) await blockStream(guarded.blocked);
    for (const next of guarded.events) {
      const failed = await forwardEvent(next);
      if (failed) return failed;
    }
    return undefined;
  };
  const forwardEvent = async (ev: CanonicalStreamEvent): Promise<ClassifiedError | undefined> => {
    if (ev.type === 'error') {
      // Adapters name the failure in the event code; anything unknown is a server error.
      const classified: ClassifiedError = /overload/i.test(ev.code)
        ? { class: 'overloaded', retryable: true, fallbackAllowed: true, message: ev.message }
        : ev.code === 'rate_limit'
          ? { class: 'rate_limit', retryable: true, fallbackAllowed: true, message: ev.message }
          : ev.code === 'timeout'
            ? { class: 'timeout', retryable: true, fallbackAllowed: true, message: ev.message }
            : ev.code === 'bad_request'
              ? {
                  class: 'bad_request',
                  retryable: false,
                  fallbackAllowed: false,
                  message: ev.message,
                }
              : { class: 'server', retryable: true, fallbackAllowed: true, message: ev.message };
      if (!state.committed) return classified;
      await write(encoder.push(ev));
      throw new CommittedFailure(classified);
    }
    if (holdWhole) {
      // Headers and heartbeats go out at once so the client does not time out while it waits.
      if (!state.committed) commit();
      if (ev.type === 'text_delta') {
        heldChars += ev.text.length;
        if (heldChars > MAX_HELD_ANSWER)
          await blockStream(
            'Response blocked: the answer is too long to be checked by the guardrails',
          );
      }
      held.push(ev);
      return undefined;
    }
    // Cross-chunk response redaction (card 15.1): text deltas are buffered briefly so a match
    // split across two SSE events is still caught before it reaches the client.
    if (streamGuard.active && ev.type === 'text_delta') {
      collect(ev);
      lastTextIndex = ev.index;
      const guarded = streamGuard.push(ev.text);
      if (guarded.blocked) await blockStream(guarded.blocked);
      if (!state.committed) commit();
      if (guarded.text !== '') {
        streamGuard.observe(guarded.text);
        await write(encoder.push({ ...ev, text: guarded.text }));
      }
      return undefined;
    }
    if (ev.type !== 'usage') await releaseHeld();
    if (!state.committed) commit();
    collect(ev);
    if (ev.type === 'text_delta') streamGuard.observe(ev.text);
    await write(encoder.push(ev));
    return undefined;
  };

  try {
    const body = call.response.body;
    if (!body) throw new Error('empty upstream body');
    for await (const chunk of body) {
      call.touch();
      // Binary upstream framing (AWS event stream) is decoded by the adapter itself.
      const events = decoder.feedChunk
        ? decoder.feedChunk(chunk as Uint8Array)
        : parser.feed(chunk as Uint8Array).flatMap((event) => decoder.push(event));
      for (const ev of events) {
        const failed = await forward(ev);
        if (failed) return { ok: false, error: failed };
      }
    }
    const rest = decoder.feedChunk
      ? (decoder.flushChunks?.() ?? [])
      : parser.flush().flatMap((event) => decoder.push(event));
    for (const ev of rest) {
      const failed = await forward(ev);
      if (failed) return { ok: false, error: failed };
    }
    if (opts.toolGuard) {
      const tail = await opts.toolGuard.flush();
      if (tail.blocked) await blockStream(tail.blocked);
      for (const ev of tail.events) {
        const failed = await forwardEvent(ev);
        if (failed) return { ok: false, error: failed };
      }
    }
    if (holdWhole) await replayHeld();
    else await releaseHeld(true);
    if (streamGuard.active)
      opts.onGuardrails?.({ hits: streamGuard.hits, unknown: streamGuard.unknown });
    // Monitored policies (card 39.4) judge the answer as the client received it, on the side:
    // their calls never delay the end of the stream.
    if (streamGuard.observing) {
      const monitor = streamGuard.monitorJudgement();
      const judge = opts.judge;
      void (async () => {
        const verdicts = monitor && judge ? await judge(monitor.policies, monitor.text) : undefined;
        opts.onGuardrails?.(streamGuard.finishMonitor(verdicts));
      })().catch(() => undefined);
    }
    if (!state.committed) commit();
    const usageEstimated = encoder.usage === undefined;
    const usage = encoder.usage ?? estimateUsage(canonical, output.join(''));
    if (usageEstimated) await write(encoder.push({ type: 'usage', usage }));
    // The last usage-carrying event of the stream also carries the cost (card 36.5).
    await write(
      opts.cost
        ? withStreamCost(encoder.end(), opts.cost(usage, decoder.serviceTier))
        : encoder.end(),
    );
    raw.end();
    const assembled = assembler.result(usage);
    return {
      ok: true,
      value: {
        kind: 'stream',
        result: {
          usage,
          usageEstimated,
          ttftMs: state.ttftMs,
          // Never cache text that a stream guardrail rewrote: a replay would skip that guardrail.
          ...(streamGuard.active ? {} : { response: assembled }),
          ...(api === 'openai.responses' ? { conversation: assembled } : {}),
          assembled,
          ...(decoder.serviceTier ? { serviceTier: decoder.serviceTier } : {}),
        },
      },
    };
  } catch (error) {
    if (error instanceof CommittedFailure) {
      raw.end();
      throw error;
    }
    if (state.committed) {
      // Upstream cut after bytes were sent: standard error and end (fallback is not possible).
      const classified = classifyNetworkError(error, call.signal.reason instanceof UpstreamTimeout);
      await write(
        encoder.push({
          type: 'error',
          code: classified.class,
          message: opts.shuttingDown()
            ? 'gateway shutting down, retry the request'
            : 'upstream stream interrupted',
        }),
      );
      raw.end();
      throw new CommittedFailure(classified);
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

function emitUsageEvent(
  deps: ProxyDeps,
  config: LoadedConfig,
  e: {
    api: InboundApi;
    requestId: string;
    key: {
      id: string;
      organizationId: string;
      teamId: string | null;
      projectId: string;
      walletId?: string | undefined;
      priceMultiplier?: string | undefined;
    };
    canonical: CanonicalRequest;
    started: number;
    candidate: Candidate | undefined;
    usage: CanonicalUsage | undefined;
    usageEstimated: boolean;
    ok: boolean;
    httpStatus: number;
    ttftMs: number | undefined;
    errorCode: string | undefined;
    attempts: Awaited<ReturnType<typeof executeWithFallback>>['attempts'];
    metricProvider?: string;
    metricModel?: string;
    cacheHit?: boolean;
    cacheKind?: 'exact' | 'semantic';
    savedInputTokens?: number;
    hedgeAttempts?: number;
    routing?: UsageEvent['routing'];
    attribution?: Attribution;
    policy?: UsageEvent['policy'];
    routeDecision?: RouteDecision;
    serviceTier?: string | undefined;
    /** The customer's own key served the request (BYOK, card 35.8): charged the fee only. */
    byok?: { keyId: string; feePercent: string };
    /** The client's `x-request-id`, for correlation (request-id.ts). */
    clientRequestId?: string | undefined;
  },
): { costUsd: string; chargeUsd: string } {
  try {
    // A failed upstream request consumed no tokens (or we have no record of it); cost is zero.
    const usage: CanonicalUsage = e.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
    // Flex and priority requests are priced at the tier's rates (card 31.5).
    const tier =
      e.serviceTier === 'flex' || e.serviceTier === 'priority' ? e.serviceTier : undefined;
    // Cost, and the sale price the customer pays (card 19.4); an answer that carries its cost
    // (card 36.5) was priced by this same call with the same usage.
    const { costUsd, chargeUsd: charge } = billRequest(e.candidate?.model, usage, {
      ok: e.ok,
      cacheHit: e.cacheHit,
      serviceTier: e.serviceTier,
      priceMultiplier: e.key.priceMultiplier,
      byokFeePercent: e.byok?.feePercent,
    });
    const event: UsageEvent = {
      schemaVersion: USAGE_EVENT_SCHEMA_VERSION,
      eventId: ulid(),
      idempotencyKey: e.requestId,
      requestId: e.requestId,
      ...(e.clientRequestId ? { clientRequestId: e.clientRequestId } : {}),
      occurredAt: new Date(e.started).toISOString(),
      gatewayInstance: deps.instance,
      configVersion: config.version,
      organizationId: e.key.organizationId,
      teamId: e.key.teamId,
      projectId: e.key.projectId,
      virtualKeyId: e.key.id,
      ...(e.key.walletId ? { walletId: e.key.walletId } : {}),
      ...attributionFields(e.attribution ?? requestAttribution({}, e.canonical.user)),
      inboundApi: e.api,
      requestedModel: e.canonical.model,
      resolvedModelId: e.candidate?.model.id ?? null,
      providerId: e.candidate?.provider.id ?? null,
      credentialId: e.candidate?.credential.id ?? null,
      stream: e.canonical.stream,
      status: e.ok ? 'success' : 'error',
      httpStatus: e.httpStatus,
      ...(e.errorCode ? { errorCode: e.errorCode } : {}),
      usage,
      costUsd,
      chargeUsd: charge,
      ...(e.byok && e.ok ? { byok: e.byok } : {}),
      usageEstimated: e.usageEstimated,
      ...(e.cacheHit ? { cacheHit: true } : {}),
      ...(e.cacheKind ? { cacheKind: e.cacheKind } : {}),
      ...(e.savedInputTokens && e.savedInputTokens > 0
        ? { savedInputTokens: e.savedInputTokens }
        : {}),
      ...(e.hedgeAttempts && e.hedgeAttempts > 0 ? { hedgeAttempts: e.hedgeAttempts } : {}),
      ...(e.routing ? { routing: e.routing } : {}),
      ...(e.policy ? { policy: e.policy } : {}),
      ...(e.routeDecision ? { routeDecision: e.routeDecision } : {}),
      ...(tier && e.cacheHit !== true ? { serviceTier: tier } : {}),
      latencyMs: Date.now() - e.started,
      ...(e.ttftMs !== undefined ? { ttftMs: e.ttftMs } : {}),
      attempts: e.attempts
        .filter((a) => a.outcome !== 'skipped')
        .map((a) => ({
          providerId: a.providerId,
          modelId: a.modelId,
          credentialId: a.credentialId,
          outcome:
            a.outcome === 'success'
              ? 'success'
              : a.errorClass === 'timeout'
                ? 'timeout'
                : a.errorClass === 'rate_limit'
                  ? 'rate_limited'
                  : 'error',
          ...(a.status !== undefined ? { httpStatus: a.status } : {}),
          ...(a.errorClass ? { errorCode: a.errorClass } : {}),
          latencyMs: a.latencyMs,
          startedAt: new Date(a.startedAt).toISOString(),
        })),
    };
    deps.metrics?.observe({
      ...event,
      providerId: e.metricProvider ?? event.providerId,
      resolvedModelId: e.metricModel ?? event.resolvedModelId,
    });
    deps.onRequestComplete?.(event);
    deps.emitUsage(event);
    return { costUsd, chargeUsd: charge };
  } catch (error) {
    deps.logger.error({ err: error, requestId: e.requestId }, 'failed to build usage event');
    return { costUsd: '0', chargeUsd: '0' };
  }
}

/**
 * Session identity derived from the stable prefix of a conversation (card 12.4). Returns undefined
 * for requests without a system prompt and with a single message: those are one-off calls and
 * pinning them would only defeat load balancing.
 */
export function promptPrefixSessionKey(
  keyId: string,
  canonical: { system: unknown[]; messages: unknown[] },
): string | undefined {
  if (canonical.system.length === 0 && canonical.messages.length < 2) return undefined;
  const prefix = JSON.stringify([canonical.system, canonical.messages[0] ?? null]);
  return `${keyId}:p:${createHash('sha256').update(prefix).digest('hex').slice(0, 32)}`;
}
