/**
 * Per-tool rate limits, budgets and prices on the MCP gateway (card 38.6).
 *
 * - Limits: every limit of the organization whose `tool` pattern matches the call's upstream name
 *   (`<server>__<tool>`) applies, counted per tool and per key (or shared by the organization), on
 *   the gateway's distributed rate limiter (the same Valkey sliding windows as model requests). A
 *   full window answers HTTP 429 with `Retry-After`.
 * - Price: a call of a priced tool is metered like a web search (card 30.8): admitted against the
 *   key's rate limits and every budget that covers it (key, project, team, organization, member,
 *   end user, tags), reserved in a prepaid wallet, and published as a usage event of its own
 *   (`inboundApi` `mcp.tool`, `requestedModel` `mcp:<server>__<tool>`). The worker writes it to the
 *   request log and the usage ledger and posts the charge to the wallet ledger, so tool costs show
 *   in analytics and count in budgets. A call that never got an answer from its server is not
 *   charged; one the tool itself reported as an error is (the work was done). A call refused
 *   before it was forwarded (an approver said no, a guardrail blocked its arguments) is `denied`:
 *   its slots, budget admission and wallet reservation are released and nothing is published.
 */
import {
  type ConfigSnapshot,
  type McpToolLimitConfig,
  mcpToolAllowed,
  USAGE_EVENT_SCHEMA_VERSION,
  type UsageEvent,
  type VirtualKeyConfig,
} from '@dirouter/contracts';
import { formatUsd, parseUsd, ulid } from '@dirouter/shared';
import type { FastifyRequest } from 'fastify';

import { type Attribution, attributionFields, requestAttribution } from '../attribution.js';
import type { BudgetGuard } from '../budget-guard.js';
import type { LoadedConfig } from '../config-store.js';
import type { LimitScope, RateLimiter } from '../rate-limiter.js';
import { admitRequest } from '../spend-guard.js';
import type { WalletGuard } from '../wallet-guard.js';

export interface ToolMeterDeps {
  limiter?: RateLimiter | undefined;
  budgets?: BudgetGuard | undefined;
  wallets?: WalletGuard | undefined;
  emitUsage?: ((event: UsageEvent) => void) | undefined;
  instance: string;
}

/** A refusal with the HTTP answer it gets when the call was sent alone. */
export interface MeterRefusal {
  ok: false;
  status: number;
  message: string;
  headers: Record<string, string>;
}

/**
 * How a call ended: `success`, `error` (the tool reported one), `failed` (no answer from the
 * server) or `denied` (refused before it was forwarded).
 */
export type CallOutcome = 'success' | 'error' | 'failed' | 'denied';

export interface MeterPass {
  ok: true;
  /** Ends the call: releases its slots and, for a priced tool, charges it. Returns the price. */
  finish(outcome: CallOutcome): string | undefined;
}

/** How specific a limit is, for picking the price: a key's own first, then the exact tool. */
function rank(limit: McpToolLimitConfig): number {
  const tool = limit.tool === '*' ? 0 : limit.tool.endsWith('*') ? 1 : 2;
  return (limit.keyId ? 10 : 0) + tool;
}

const indexes = new WeakMap<ConfigSnapshot, Map<string, McpToolLimitConfig[]>>();

function byOrganization(snapshot: ConfigSnapshot): Map<string, McpToolLimitConfig[]> {
  let found = indexes.get(snapshot);
  if (!found) {
    found = new Map();
    for (const limit of snapshot.mcpControls?.toolLimits ?? []) {
      const list = found.get(limit.organizationId) ?? [];
      list.push(limit);
      found.set(limit.organizationId, list);
    }
    indexes.set(snapshot, found);
  }
  return found;
}

/** The limits that cover a call of `qualified` (`<server>__<tool>`) by `key`, and its price. */
export function toolLimits(
  snapshot: ConfigSnapshot,
  key: VirtualKeyConfig,
  qualified: string,
): { scopes: LimitScope[]; priceUsd?: string } {
  const matching = (byOrganization(snapshot).get(key.organizationId) ?? []).filter(
    (l) => (!l.keyId || l.keyId === key.id) && mcpToolAllowed([l.tool], qualified),
  );
  const scopes = matching
    .filter((l) => l.requestsPerMinute !== undefined || l.maxConcurrency !== undefined)
    .map((l) => ({
      name: `mcptool:${key.organizationId}:${l.id}:${qualified}:${l.perKey ? key.id : '*'}`,
      limit: {
        ...(l.requestsPerMinute ? { requestsPerMinute: l.requestsPerMinute } : {}),
        ...(l.maxConcurrency ? { maxConcurrency: l.maxConcurrency } : {}),
      },
    }));
  const priced = matching
    .filter((l) => l.priceUsd !== undefined)
    .sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id))[0];
  return { scopes, ...(priced?.priceUsd ? { priceUsd: priced.priceUsd } : {}) };
}

const retryAfter = (ms: number) => String(Math.max(1, Math.ceil(ms / 1000)));

export class ToolMeter {
  constructor(private readonly deps: () => ToolMeterDeps) {}

  /**
   * Admits a call. Every admission counts against the tool's limits, a later round of a call
   * resumed on another replica (card 38.3) included: only a round that takes over its call's held
   * pass skips the meter, and it does so without coming here.
   */
  async enter(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    req: FastifyRequest,
    qualified: string,
  ): Promise<MeterPass | MeterRefusal> {
    const deps = this.deps();
    const { scopes, priceUsd } = toolLimits(config.snapshot, key, qualified);
    if (scopes.length === 0 && !priceUsd) return { ok: true, finish: () => undefined };
    const requestId = `mcp_${ulid()}`;

    let slots: { release(): void } | undefined;
    if (scopes.length > 0 && deps.limiter) {
      const admission = await deps.limiter.acquire(scopes, 0, requestId);
      if (!admission.ok)
        return {
          ok: false,
          status: 429,
          message:
            admission.kind === 'concurrency'
              ? `Too many concurrent calls of tool '${qualified}'`
              : `Rate limit of tool '${qualified}' reached; retry in ${retryAfter(admission.retryAfterMs)} s`,
          headers: { ...admission.headers, 'retry-after': retryAfter(admission.retryAfterMs) },
        };
      slots = admission;
    }
    if (!priceUsd) return { ok: true, finish: () => (slots?.release(), undefined) };

    // A priced call: budgets, the key's own rate limits and the wallet, like a web search.
    const attribution: Attribution = requestAttribution(req.headers, undefined, key);
    const requested = `mcp:${qualified}`;
    const admitted = await admitRequest(deps, {
      config,
      key,
      candidates: [],
      requested,
      estimatedTokens: 0,
      requestId,
      attribution,
    });
    if (!admitted.ok) {
      slots?.release();
      return {
        ok: false,
        status: admitted.error.status,
        message: admitted.error.message,
        headers: admitted.headers,
      };
    }
    const price = parseUsd(priceUsd);
    const walletId = key.walletId;
    if (walletId && deps.wallets) {
      const reservation = await deps.wallets.reserve(walletId, requestId, formatUsd(price));
      if (!reservation.ok) {
        admitted.cancel();
        slots?.release();
        return {
          ok: false,
          status: 402,
          message: `Insufficient credit for a call of tool '${qualified}'`,
          headers: {},
        };
      }
    }
    const started = Date.now();
    let done = false;
    return {
      ok: true,
      finish: (outcome) => {
        if (done) return undefined;
        done = true;
        slots?.release();
        if (outcome === 'denied') {
          // Never forwarded: nothing to charge or publish, the reservation is given back.
          if (walletId) deps.wallets?.settle(walletId, requestId, '0');
          admitted.cancel();
          return undefined;
        }
        const charged = outcome === 'failed' ? 0n : price;
        const costUsd = formatUsd(charged);
        const event: UsageEvent = {
          schemaVersion: USAGE_EVENT_SCHEMA_VERSION,
          eventId: ulid(),
          idempotencyKey: requestId,
          requestId,
          occurredAt: new Date(started).toISOString(),
          gatewayInstance: deps.instance,
          configVersion: config.snapshot.version,
          organizationId: key.organizationId,
          teamId: key.teamId,
          projectId: key.projectId,
          virtualKeyId: key.id,
          ...(walletId ? { walletId } : {}),
          ...attributionFields(attribution),
          inboundApi: 'mcp.tool',
          requestedModel: requested,
          resolvedModelId: null,
          providerId: null,
          credentialId: null,
          stream: false,
          status: outcome === 'success' ? 'success' : 'error',
          httpStatus: outcome === 'failed' ? 502 : 200,
          ...(outcome === 'success'
            ? {}
            : { errorCode: outcome === 'failed' ? 'upstream_error' : 'tool_error' }),
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
          // The organization prices its own tools: what it pays and what is charged are the same.
          costUsd,
          chargeUsd: costUsd,
          usageEstimated: false,
          latencyMs: Date.now() - started,
          attempts: [],
        };
        deps.emitUsage?.(event);
        if (walletId) deps.wallets?.settle(walletId, requestId, costUsd);
        admitted.finish({ tokens: 0, costUsd });
        return charged > 0n ? costUsd : undefined;
      },
    };
  }
}
