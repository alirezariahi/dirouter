/**
 * Hot path: /v1/chat/completions and /v1/messages (card 4.9).
 * auth → validation → canonical → resolve → retry/fallback → response translation → usage event.
 */
import type { CanonicalRequest, InboundApi, RouteDecision, UsageEvent } from '@dirouter/contracts';
import { estimateRequestTokens, pricingForServiceTier, roughTokens } from '@dirouter/model-catalog';
import { acceptsMedia } from '@dirouter/providers';
import {
  type Candidate,
  type classifyRequest,
  isAutoAlias,
  encodeExplanation,
  explainPlan,
  isPlanError,
  parseModelSuffixes,
  planRoute,
  type RoutePlan,
} from '@dirouter/routing';
import {
  DiRouterError,
  formatUsd,
  NotFoundError,
  parseUsd,
  RateLimitError,
  ForbiddenError,
} from '@dirouter/shared';
import { mediaNeeds } from '@dirouter/translator';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { authenticate, extractApiKey } from './auth.js';
import { byokPlan, byokWorstCaseUnits, hasCustomerKeys, settleByokPlan } from './byok.js';
import { wantsCost } from './request-cost.js';
import { worstCaseChargeUsd } from './wallet-guard.js';
import { admitRequest, budgetScopes, type Spent } from './spend-guard.js';
import { requestAttribution } from './attribution.js';
import { cacheDirectivesOf, readsCache } from './cache-control.js';
import { compressRequest } from './compress.js';
import { overflowPolicyFor } from './context-overflow.js';
import { repairKindsFor, repairRequest, withoutDropParams } from './shaping.js';
import { guardChatRequest, guardContext } from './guardrail-pipeline.js';
import { type BodyCapture, startBodyCapture } from './body-capture.js';
import { policiesFor } from './guardrails.js';
import {
  type Attributes,
  genAiProviderName,
  genAiRequestAttributes,
  genAiResponseAttributes,
} from './genai.js';
import { applyRoutingRules, applyTrafficSplit } from './routing-policy.js';
import type { AutoControls } from './auto-controls.js';
import { clientRequestIdOf } from './request-id.js';
import { shadowPolicyFor } from './shadow.js';
import {
  planErrorToClient,
  type RequestRouting,
  routingFromRequest,
  suffixedRequest,
  withoutRoutingFields,
  withSuffixes,
} from './route-request.js';
import type { ProxyDeps } from './proxy-deps.js';
import { sendError } from './proxy-errors.js';
import { parseInbound } from './proxy-protocol.js';
import { continueConversation, sessionKeyFor } from './proxy-session.js';
import { abortOnDisconnect } from './proxy-stream.js';
import { emitUsageEvent, observeRejected } from './proxy-usage.js';
import {
  decideAutoRoute,
  EXPLAIN_HEADER,
  fitToContext,
  routeDecisionOf,
  wantsExplanation,
} from './proxy-plan.js';
import { runRoute } from './proxy-route.js';
import { answerFromCache, lookupCache } from './proxy-cache.js';

/**
 * `POST /v1/messages/count_tokens` (Anthropic-compatible, card 4.9): local estimate with the tokenizer
 * and no upstream call. Claude Code and the SDK use it to manage context.
 */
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
    observeRejected(deps, { api, requestId, headers: req.headers, started, model, status });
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

  // `/v1/responses` conversation continuation (card 11.2).
  const continuing = continueConversation(deps, api, req.body, key, canonical);
  if (continuing) {
    const continued = await continuing;
    if (continued instanceof DiRouterError) {
      sendError(reply, api, continued, requestId);
      observeEarly(reply.statusCode);
      return;
    }
    canonical = continued;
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
  const sessionKey = sessionKeyFor(config, key.id, req.headers, canonical);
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
    const auto = await decideAutoRoute(
      deps,
      config,
      key,
      req,
      reply,
      routeName,
      autoRouting,
      canonical,
      estimatedInputTokens,
      requestId,
    );
    if ('error' in auto) {
      sendError(
        reply,
        api,
        new NotFoundError('model_not_found', { message: auto.error, param: 'model' }),
        requestId,
      );
      finishSpan('error', { 'gateway.error': 'auto_routing' });
      observeEarly(reply.statusCode);
      return;
    }
    ({ routing, controls, classification: autoClassification } = auto);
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
    const fitted = await fitToContext(
      deps,
      config,
      key,
      req,
      reply,
      canonical,
      overflowPolicy,
      {
        model: routing?.target ?? routeName,
        organizationTarget: Boolean(routing) || ruleRouted,
        fallbackModels: requestRouting.fallbackModels,
        preferences: requestRouting.preferences,
        dataPolicy: requestRouting.dataPolicy,
        freeOnly: suffix.freeOnly,
      },
      requestId,
    );
    if (fitted) {
      canonical = fitted.request;
      estimatedInputTokens = fitted.inputTokens;
      contextOverflow = fitted.contextOverflow;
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

  // Client disconnect or the drain deadline → abort all attempts and upstream.
  const clientGone = abortOnDisconnect(reply, deps.lifecycle);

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
  const hit =
    !zeroRetention && readsCache(cacheDirectives) && cacheAllowed && firstCandidate
      ? await lookupCache(
          deps,
          config,
          req,
          requestId,
          key,
          canonical,
          cacheDirectives,
          firstCandidate,
        )
      : undefined;
  if (hit) {
    admission.cancel();
    const { response: cached, kind: cacheKind } = hit;
    const cachedCharge = answerFromCache(deps, config, req, reply, hit, {
      api,
      requestId,
      started,
      key,
      canonical,
      firstCandidate,
      attribution,
      policy,
      capture,
      keepConversation,
    });
    // Cached answers cost nothing upstream but may be sold (sale.cacheMultiplier, card 19.4).
    settleWallet(cachedCharge.chargeUsd);
    finishSpan('ok', {
      'gateway.cache': cacheKind,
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
        keepConversation,
        cacheDirectives,
        ...(cachePurgeSeq !== undefined ? { cachePurgeSeq } : {}),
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
