/**
 * Planning a request's route on the hot path: the automatic model choice of the `auto*` aliases
 * (cards 20.4 and 32.8), fitting a too-long conversation to the context the route offers (card
 * 43.3), and what is kept of the plan: the routing explanation the client may ask for (card 32.7)
 * and the decision the request log keeps (card 32.5).
 */
import type {
  CanonicalRequest,
  ModelConfig,
  RouteDecision,
  UsageEvent,
  VirtualKeyConfig,
} from '@dirouter/contracts';
import { estimateRequestTokens, roughTokens } from '@dirouter/model-catalog';
import {
  type AutoAlias,
  classifyRequest,
  decideAuto,
  isPlanError,
  type PlanInput,
  planRoute,
  type RouteExplanation,
} from '@dirouter/routing';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { requestAttribution } from './attribution.js';
import { type AutoControls, autoControls } from './auto-controls.js';
import { byokPlan, hasCustomerKeys } from './byok.js';
import type { LoadedConfig } from './config-store.js';
import {
  type overflowPolicyFor,
  shortenForContext,
  TRUNCATION_HEADER,
} from './context-overflow.js';
import type { ProxyDeps, SummaryCarry } from './proxy-deps.js';

/**
 * What the request log keeps of a route plan (card 32.5): the data policy and every target removed
 * while planning. Undefined when there is nothing to tell.
 */
export function routeDecisionOf(e: RouteExplanation): RouteDecision {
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
export const EXPLAIN_HEADER = 'x-dirouter-routing';

/**
 * The models that could actually serve the request, whatever its size (card 43.3): the same plan
 * the request will route on (enabled models and providers, closed breakers, usable credentials,
 * data policy and provider preferences), without the context filter and without moving a
 * round-robin combo on. With customer keys (BYOK) their targets count as well, whatever the
 * platform's own health. Duplicates are fine: only the largest window matters.
 */
export function servableModels(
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
export function wantsExplanation(headers: FastifyRequest['headers']): boolean {
  const value = headers['x-dirouter-explain'];
  return typeof value === 'string' && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
}

/**
 * Automatic model choice for an `auto*` alias (card 20.4): the request is classified by rules, and
 * by a small model when the rules are unsure, then the alias picks its target within the cost tier
 * and model sets of automatic routing (card 32.8). An error when no target fits.
 */
export async function decideAutoRoute(
  deps: ProxyDeps,
  config: LoadedConfig,
  key: VirtualKeyConfig,
  req: FastifyRequest,
  reply: FastifyReply,
  alias: AutoAlias,
  autoRouting: NonNullable<LoadedConfig['snapshot']['settings']['autoRouting']>,
  canonical: CanonicalRequest,
  estimatedInputTokens: number,
  requestId: string,
): Promise<
  | { error: string }
  | {
      routing: NonNullable<UsageEvent['routing']>;
      controls: AutoControls;
      classification: ReturnType<typeof classifyRequest>;
    }
> {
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
  if ('error' in decision) return { error: decision.error };
  const routing = {
    ...decision,
    reasons: [...decision.reasons, ...held.reasons()],
    classifierMicros: Math.round(classifierElapsed * 1_000),
    ...(held.policy?.costTier ? { costTier: held.policy.costTier } : {}),
  };
  void reply.header('x-dirouter-auto', `${decision.target}; type=${classification.taskType}`);
  deps.logger.debug({ requestId, routing }, 'auto routing decision');
  return { routing, controls: held, classification };
}

/**
 * Context overflow (card 43.3): when no model the request may go to has the context for it, the
 * organization may have chosen to drop or summarize the oldest turns instead of failing. Undefined
 * when the request is left as it is.
 */
export async function fitToContext(
  deps: ProxyDeps,
  config: LoadedConfig,
  key: VirtualKeyConfig,
  req: FastifyRequest,
  reply: FastifyReply,
  canonical: CanonicalRequest,
  overflowPolicy: NonNullable<ReturnType<typeof overflowPolicyFor>>,
  plan: Omit<PlanInput, 'key' | 'resolve'>,
  requestId: string,
): Promise<
  | {
      request: CanonicalRequest;
      inputTokens: number;
      contextOverflow: NonNullable<RouteDecision['contextOverflow']>;
    }
  | undefined
> {
  // The summary call goes only where this request may go, for the same end user (tags and the
  // cost center follow from the same key and headers).
  const carry: SummaryCarry = {
    provider: (req.body as { provider?: unknown } | undefined)?.provider ?? undefined,
    endUser: requestAttribution(req.headers, canonical.user, key).endUser,
  };
  const shortened = await shortenForContext(canonical, overflowPolicy, {
    models: servableModels(config, key, plan),
    estimate: (request) => estimateRequestTokens(request, roughTokens),
    summarize: (summaryModel, transcript) =>
      deps.summarizeWithModel?.(summaryModel, transcript, req, carry) ?? Promise.resolve(undefined),
  });
  if (!shortened) return undefined;
  const contextOverflow = {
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
  return { request: shortened.request, inputTokens: shortened.inputTokensAfter, contextOverflow };
}
