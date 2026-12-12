/**
 * The usage event of a request (card 4.9): built once the request ends, priced with the same call
 * that priced the answer, and handed to the metrics, the request log and the usage queue. It is
 * never awaited on the response path.
 */
import {
  type CanonicalRequest,
  type CanonicalUsage,
  type InboundApi,
  type RouteDecision,
  USAGE_EVENT_SCHEMA_VERSION,
  type UsageEvent,
} from '@dirouter/contracts';
import type { Candidate, executeWithFallback } from '@dirouter/routing';
import { ulid } from '@dirouter/shared';
import type { FastifyRequest } from 'fastify';

import { type Attribution, attributionFields, requestAttribution } from './attribution.js';
import type { LoadedConfig } from './config-store.js';
import type { ProxyDeps } from './proxy-deps.js';
import { billRequest } from './request-cost.js';
import { clientRequestIdField } from './request-id.js';

/**
 * A request that ended before it reached a provider (no configuration, a bad body, a guardrail, a
 * limit, …): counted in the metrics and the request log like any other, with no usage event.
 */
export function observeRejected(
  deps: ProxyDeps,
  r: {
    api: InboundApi;
    requestId: string;
    headers: FastifyRequest['headers'];
    started: number;
    /** The model the client asked for, as far as it is known. */
    model: string;
    status: number;
  },
): void {
  const event: UsageEvent = {
    schemaVersion: USAGE_EVENT_SCHEMA_VERSION,
    eventId: ulid(),
    idempotencyKey: r.requestId,
    requestId: r.requestId,
    ...clientRequestIdField(r.headers),
    occurredAt: new Date(r.started).toISOString(),
    gatewayInstance: deps.instance,
    configVersion: deps.store.current?.version ?? 0,
    organizationId: '',
    teamId: null,
    projectId: '',
    virtualKeyId: '',
    inboundApi: r.api,
    requestedModel: r.model,
    resolvedModelId: null,
    providerId: null,
    credentialId: null,
    stream: false,
    status: r.status >= 200 && r.status < 400 ? 'success' : 'error',
    httpStatus: r.status,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: '0.00000000',
    usageEstimated: false,
    latencyMs: Date.now() - r.started,
    attempts: [],
  };
  deps.metrics?.observe(event);
  deps.onRequestComplete?.(event);
}

export function emitUsageEvent(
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
    /**
     * A failed request that is billed all the same: a stream cut after its first byte, charged
     * for what it consumed (`usage`). Without it a failure costs nothing.
     */
    billed?: boolean;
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
    // A failed upstream request consumed no tokens (or we have no record of it); cost is zero,
    // unless it is billed for what a cut stream consumed.
    const billed = e.ok || e.billed === true;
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
      ok: billed,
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
      ...(e.byok && billed ? { byok: e.byok } : {}),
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
