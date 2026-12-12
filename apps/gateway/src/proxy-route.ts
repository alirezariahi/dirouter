/**
 * Running a planned route (cards 4.9, 5.x and 35.8): one upstream attempt per candidate with
 * retries, fallback and hedging, the customer's own keys first, then the answer to the client
 * (JSON, or the stream the attempt already wrote), the caches, the routing statistics and the
 * usage event.
 */
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalUsage,
  InboundApi,
  RouteDecision,
  UsageEvent,
  VirtualKeyConfig,
} from '@dirouter/contracts';
import { estimateUsage } from '@dirouter/model-catalog';
import { adapterForProvider, classified, classifyNetworkError } from '@dirouter/providers';
import {
  type AttemptResult,
  type BulkheadRegistry,
  type Candidate,
  executeWithFallback,
  executeWithHedging,
  HedgeBudget,
  encodeExplanation,
  type ExplainAttempt,
  type ResolvedRoute,
  type RouteExplanation,
  withAttempts,
} from '@dirouter/routing';
import { DiRouterError } from '@dirouter/shared';
import { UnsupportedContentError } from '@dirouter/translator';
import type { FastifyReply, FastifyRequest } from 'fastify';

import type { LoadedConfig } from './config-store.js';
import {
  BYOK_FALLBACK_ON,
  BYOK_HEADER,
  byokKeyOf,
  type ByokPlan,
  executeWithByok,
  outboundProxyFor,
} from './byok.js';
import { billRequest, wantsCost, withUsageCost } from './request-cost.js';
import type { Spent } from './spend-guard.js';
import type { Attribution } from './attribution.js';
import {
  cacheKeyFor,
  isCacheable,
  isSemanticCacheable,
  semanticSettingsFor,
  semanticText,
} from './cache.js';
import { type CacheDirectives, effectiveTtlSeconds } from './cache-control.js';
import { refusesContextEditing, withBeta, withContextEditing } from './context-editing.js';
import {
  aliasPolicyFor,
  dropParamsFor,
  dropReporterFor,
  PARAMS_HEADER,
  repairAnswer,
  repairKindsFor,
  shapeForCandidate,
} from './shaping.js';
import { externalVerdicts } from './classifiers.js';
import {
  guardChatResponse,
  guardContext,
  reportStage,
  StreamToolCallGuard,
} from './guardrail-pipeline.js';
import type { BodyCapture } from './body-capture.js';
import { policiesFor } from './guardrails.js';
import type { TraceSpan } from './tracing.js';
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
import { clientRequestIdOf } from './request-id.js';
import type { ProxyDeps } from './proxy-deps.js';
import { sendError, toClientError } from './proxy-errors.js';
import { encodeResponse } from './proxy-protocol.js';
import { storeResponseState } from './proxy-session.js';
import { CommittedFailure, type CommittedSpend, type Outcome, pipeStream } from './proxy-stream.js';
import { emitUsageEvent } from './proxy-usage.js';
import { EXPLAIN_HEADER } from './proxy-plan.js';

export async function runRoute(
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
    /** Whether `/v1/responses` may keep this turn for `previous_response_id` (no ZDR, no `store: false`). */
    keepConversation: boolean;
    /** The client's cache directives (card 43.1). */
    cacheDirectives?: CacheDirectives;
    /** The purge sequence noted before the provider call (card 43.1). */
    cachePurgeSeq?: number;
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

  // What a stream cut after its first byte consumed (client gone, upstream cut): billed below.
  let committedSpend: CommittedSpend | undefined;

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
      if (error instanceof CommittedFailure) {
        // Only one attempt ever commits (a hedge loser stops before its first byte).
        if (error.spent) committedSpend = error.spent;
        return { ok: false, committed: true, error: error.classified };
      }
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
  // A stream cut after its first byte (the client went away, the upstream broke off) is billed
  // for what it consumed, like a finished one: the provider bills the platform for it too. Its
  // event stays an error, and the usage is marked estimated when the provider sent none.
  const cut = !result.ok && result.reason === 'committed' ? committedSpend : undefined;
  const usage = result.ok
    ? result.value.kind === 'json'
      ? result.value.response.usage
      : result.value.result.usage
    : cut?.usage;
  const usageEstimated = result.ok
    ? result.value.kind === 'json'
      ? result.value.usageEstimated
      : result.value.result.usageEstimated
    : (cut?.usageEstimated ?? false);
  // The candidate that consumed the tokens: the one that answered, or the one whose stream was cut.
  const spentOn = result.ok ? result.candidate : cut ? candidate : undefined;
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
    ...(cut ? { billed: true } : {}),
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
      : cut?.serviceTier,
    hedgeAttempts: result.ok ? ((result as { hedgeAttempts?: number }).hedgeAttempts ?? 0) : 0,
    ...(spentOn && byokFee(spentOn) !== undefined
      ? {
          byok: {
            keyId: spentOn.credential.id,
            feePercent: byokFee(spentOn) ?? '0',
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
    candidate: spentOn,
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
