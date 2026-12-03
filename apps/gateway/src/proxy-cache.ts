/**
 * Response caches on the hot path (cards 13.1, 13.2 and 43.1): the lookup before any provider is
 * called, and the answer served from a hit. Fresh answers are stored where the route ends
 * (proxy-route.ts).
 */
import type {
  CanonicalRequest,
  CanonicalResponse,
  InboundApi,
  UsageEvent,
  VirtualKeyConfig,
} from '@dirouter/contracts';
import type { Candidate } from '@dirouter/routing';
import type { FastifyReply, FastifyRequest } from 'fastify';

import type { Attribution } from './attribution.js';
import type { BodyCapture } from './body-capture.js';
import {
  cacheKeyFor,
  isCacheable,
  isSemanticCacheable,
  semanticSettingsFor,
  semanticText,
} from './cache.js';
import type { CacheDirectives } from './cache-control.js';
import type { LoadedConfig } from './config-store.js';
import { guardChatResponse, guardContext } from './guardrail-pipeline.js';
import { policiesFor } from './guardrails.js';
import type { ProxyDeps } from './proxy-deps.js';
import { encodeResponse } from './proxy-protocol.js';
import { storeResponseState } from './proxy-session.js';
import { sendReplayedStream } from './proxy-stream.js';
import { emitUsageEvent } from './proxy-usage.js';
import { billRequest, wantsCost, withUsageCost, ZERO_USAGE } from './request-cost.js';
import { clientRequestIdOf } from './request-id.js';

export interface CacheHit {
  response: CanonicalResponse;
  kind: 'exact' | 'semantic';
}

/**
 * Exact first (cheap), then semantic (control-api, fail-open and time-boxed). Response guardrails
 * apply to cached answers too: the entry may come from another key of the project, or predate a
 * policy. A blocked entry is treated as a miss, and a redacted copy is served without touching the
 * stored one.
 */
export async function lookupCache(
  deps: ProxyDeps,
  config: LoadedConfig,
  req: FastifyRequest,
  requestId: string,
  key: VirtualKeyConfig,
  canonical: CanonicalRequest,
  cacheDirectives: CacheDirectives,
  firstCandidate: Candidate,
): Promise<CacheHit | undefined> {
  const settings = config.snapshot.settings;
  let cached: CanonicalResponse | undefined;
  let cacheKind: 'exact' | 'semantic' | undefined;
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
  return cached && cacheKind ? { response: cached, kind: cacheKind } : undefined;
}

/**
 * Answers the client from a cache hit: the provider is skipped entirely and the answer is billed
 * at the cache share of the sale price. Returns what the usage event charged.
 */
export function answerFromCache(
  deps: ProxyDeps,
  config: LoadedConfig,
  req: FastifyRequest,
  reply: FastifyReply,
  hit: CacheHit,
  r: {
    api: InboundApi;
    requestId: string;
    started: number;
    key: VirtualKeyConfig;
    canonical: CanonicalRequest;
    firstCandidate: Candidate | undefined;
    attribution: Attribution;
    policy: UsageEvent['policy'];
    capture: BodyCapture | undefined;
    /** Whether `/v1/responses` may keep this turn (no zero data retention, no `store: false`). */
    keepConversation: boolean;
  },
): { costUsd: string; chargeUsd: string } {
  const { api, requestId, started, key, canonical, firstCandidate, attribution, policy, capture } =
    r;
  const cached = hit.response;
  const cacheKind = hit.kind;
  // A cached answer can be continued with previous_response_id like a fresh one.
  if (r.keepConversation) storeResponseState(deps, api, key, canonical, cached);
  deps.metrics?.cacheHit(cacheKind);
  void reply
    .header('x-dirouter-cache', cacheKind)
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
    sendReplayedStream(reply, api, canonical, cached, includeUsage, cachedCost);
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
  return emitUsageEvent(deps, config, {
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
}
