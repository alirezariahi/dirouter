/**
 * The cost of one request, told to the client (card 36.5).
 *
 * - Opt-in per request: the header `x-dirouter-cost: true`, or `"usage": { "include": true }` in a
 *   chat completions or Responses body (the OpenRouter convention). Without it, answers are
 *   byte-for-byte what they were.
 * - The amount is what the caller is charged (`chargeUsd` of the usage event: the sale price with
 *   the customer group's multiplier), never the platform's own purchase cost. It is computed by
 *   `billRequest`, the same call that fills the usage event, so the figure in the answer is the
 *   figure in the request log and in the wallet ledger.
 * - JSON answers of chat completions, Responses and Messages get `usage.cost` (a number, USD) and
 *   `usage.cost_usd` (the exact decimal string). Streams get both in their last usage-carrying
 *   event: the final usage chunk before `[DONE]`, `message_delta`, or `response.completed`.
 * - Every other billed path that answers in one piece (embeddings, images, speech, transcription,
 *   rerank, moderations) answers with the header `x-dirouter-cost`. The Gemini format, batches,
 *   videos, Realtime and pass-through do not carry the cost in the answer; their requests are
 *   read with the lookup endpoint.
 * - `GET /v1/requests/:id` (also `GET /v1/generation?id=`) returns cost, provider and tokens of
 *   one request by the id of its `x-dirouter-request-id` response header (the gateway's own id)
 *   or of its `x-request-id` header (the id the client sent, when it sent one: then the latest
 *   request with that id; see request-id.ts). Requests this replica served in
 *   the last minutes are answered from memory; older ones, and those of other replicas, from the
 *   request log through the control plane.
 */
import type {
  CanonicalUsage,
  ConfigSnapshot,
  InboundApi,
  ModelPricing,
  SalePrice,
  UsageEvent,
} from '@dirouter/contracts';
import { computeCostUsd, pricingForServiceTier } from '@dirouter/model-catalog';
import { formatUsd } from '@dirouter/shared';

import { byokFeeUnits } from './byok.js';
import { chargeUnits } from './pricing.js';

export const COST_HEADER = 'x-dirouter-cost';

export const ZERO_USAGE: CanonicalUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};

const asked = new WeakSet<object>();

/**
 * Whether the client asked for the cost of this request in its answer. The first call for a
 * request also takes the `usage` opt-in out of its body: it is addressed to the gateway, and a
 * provider that validates its input would refuse the unknown field.
 */
export function wantsCost(req: {
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}): boolean {
  if (asked.has(req)) return true;
  const header = req.headers[COST_HEADER];
  let wanted = typeof header === 'string' && /^(1|true|yes)$/i.test(header.trim());
  const body = req.body;
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const usage = (body as { usage?: unknown }).usage;
    if (typeof usage === 'object' && usage !== null && 'include' in usage) {
      wanted ||= (usage as { include?: unknown }).include === true;
      delete (body as { usage?: unknown }).usage;
    }
  }
  if (wanted) asked.add(req);
  return wanted;
}

export interface Billed {
  /** What the platform pays the provider. */
  costUsd: string;
  /** What the caller pays. */
  chargeUsd: string;
}

/**
 * Cost and charge of a chat request, for the usage event and for the answer. A failed request
 * costs nothing, a cache hit costs nothing upstream and is sold at the cache share, and flex and
 * priority requests are priced at the tier's rates (card 31.5).
 */
export function billRequest(
  model: { pricing: ModelPricing; sale?: SalePrice | undefined } | undefined,
  usage: CanonicalUsage,
  options: {
    ok: boolean;
    cacheHit?: boolean | undefined;
    serviceTier?: string | undefined;
    priceMultiplier?: string | undefined;
    /**
     * Set when the customer's own provider key served the request (BYOK, card 35.8): the platform
     * paid nothing, and the customer pays this share of the normal sale price.
     */
    byokFeePercent?: string | undefined;
  },
): Billed {
  const tier =
    options.serviceTier === 'flex' || options.serviceTier === 'priority'
      ? options.serviceTier
      : undefined;
  const priced = model
    ? { ...model, pricing: pricingForServiceTier(model.pricing, tier) }
    : undefined;
  if (!priced || !options.ok) return { costUsd: '0', chargeUsd: '0.00000000' };
  const charge = chargeUnits(usage, priced, {
    groupMultiplier: options.priceMultiplier,
    cacheHit: options.cacheHit === true,
  });
  if (options.byokFeePercent !== undefined)
    return { costUsd: '0', chargeUsd: formatUsd(byokFeeUnits(charge, options.byokFeePercent)) };
  return {
    costUsd: options.cacheHit === true ? '0' : computeCostUsd(usage, priced.pricing),
    chargeUsd: formatUsd(charge),
  };
}

const costFields = (charge: string) => ({ cost: Number(charge), cost_usd: charge });

/** A JSON answer with the cost in its usage object; the Gemini format has none and is left alone. */
export function withUsageCost<T>(api: InboundApi, body: T, charge: string): T {
  if (api === 'gemini.generate' || typeof body !== 'object' || body === null) return body;
  const usage = (body as { usage?: unknown }).usage;
  return {
    ...body,
    usage: { ...(typeof usage === 'object' && usage !== null ? usage : {}), ...costFields(charge) },
  };
}

/**
 * The closing SSE text of a stream with the cost added to its last usage object: the final
 * usage chunk of chat completions, `message_delta` of Messages, `response.completed` of Responses.
 */
export function withStreamCost(sse: string, charge: string): string {
  const lines = sse.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (!line.startsWith('data: {')) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line.slice(6)) as Record<string, unknown>;
    } catch {
      continue;
    }
    const response = event.response as Record<string, unknown> | undefined;
    if (typeof event.usage === 'object' && event.usage !== null)
      event.usage = { ...event.usage, ...costFields(charge) };
    else if (typeof response?.usage === 'object' && response.usage !== null)
      event.response = { ...response, usage: { ...response.usage, ...costFields(charge) } };
    else continue;
    lines[i] = `data: ${JSON.stringify(event)}`;
    return lines.join('\n');
  }
  return sse;
}

/** One request as the lookup endpoint returns it. */
export interface RequestDetails {
  id: string;
  object: 'request';
  created_at: string;
  status: 'success' | 'error';
  http_status: number;
  error_code: string | null;
  api: string;
  model: string;
  resolved_model: string | null;
  provider: string | null;
  stream: boolean;
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    reasoning_tokens: number;
    estimated: boolean;
  };
  /** What the caller was charged, as an exact decimal string and as a number. */
  cost_usd: string;
  cost: number;
  cache_hit: boolean;
  latency_ms: number;
  ttft_ms: number | null;
  /** `gateway`: from this replica's memory; `log`: from the stored request log. */
  source: 'gateway' | 'log';
}

export function requestDetails(event: UsageEvent, snapshot: ConfigSnapshot): RequestDetails {
  const charge = event.chargeUsd ?? event.costUsd;
  return {
    id: event.requestId,
    object: 'request',
    created_at: event.occurredAt,
    status: event.status,
    http_status: event.httpStatus,
    error_code: event.errorCode ?? null,
    api: event.inboundApi,
    model: event.requestedModel,
    resolved_model: snapshot.models.find((m) => m.id === event.resolvedModelId)?.slug ?? null,
    provider: snapshot.providers.find((p) => p.id === event.providerId)?.slug ?? null,
    stream: event.stream,
    usage: {
      input_tokens: event.usage.inputTokens,
      output_tokens: event.usage.outputTokens,
      total_tokens: event.usage.inputTokens + event.usage.outputTokens,
      cache_read_tokens: event.usage.cacheReadTokens,
      cache_write_tokens: event.usage.cacheWriteTokens,
      reasoning_tokens: event.usage.reasoningTokens,
      estimated: event.usageEstimated,
    },
    cost_usd: charge,
    cost: Number(charge),
    cache_hit: event.cacheHit === true,
    latency_ms: event.latencyMs,
    ttft_ms: event.ttftMs ?? null,
    source: 'gateway',
  };
}

/**
 * The usage events this replica emitted most recently, by request id, so a client can look a
 * request up right after it finished, before the worker has written it. Bounded in count and age.
 */
export class RecentRequests {
  readonly #events = new Map<string, { event: UsageEvent; at: number }>();
  /** `organization\0clientRequestId` → key of the latest event sent with that id. */
  readonly #byClientId = new Map<string, string>();
  readonly #max: number;
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(options: { max?: number; ttlMs?: number; now?: () => number } = {}) {
    this.#max = options.max ?? 5_000;
    this.#ttlMs = options.ttlMs ?? 10 * 60_000;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#events.size;
  }

  remember(event: UsageEvent): void {
    // Shadow copies are not the customer's requests (card 32.4).
    if (event.shadow) return;
    const id = `${event.organizationId}\u0000${event.requestId}`;
    this.#events.delete(id);
    this.#events.set(id, { event, at: this.#now() });
    // The client's own id finds the latest request it was sent with, in its organization only.
    if (event.clientRequestId) {
      const alias = `${event.organizationId}\u0000${event.clientRequestId}`;
      this.#byClientId.delete(alias);
      this.#byClientId.set(alias, id);
      if (this.#byClientId.size > this.#max) {
        const oldest = this.#byClientId.keys().next();
        if (!oldest.done) this.#byClientId.delete(oldest.value);
      }
    }
    if (this.#events.size > this.#max) {
      const oldest = this.#events.keys().next();
      if (!oldest.done) this.#events.delete(oldest.value);
    }
  }

  /** The event of this organization's request, when this replica served it recently. */
  find(organizationId: string, requestId: string): UsageEvent | undefined {
    const direct = `${organizationId}\u0000${requestId}`;
    // The gateway's own id first; then the id the client sent (its latest request with it).
    const id = this.#events.has(direct) ? direct : (this.#byClientId.get(direct) ?? direct);
    const entry = this.#events.get(id);
    if (!entry) return undefined;
    if (this.#now() - entry.at > this.#ttlMs) {
      this.#events.delete(id);
      return undefined;
    }
    return entry.event;
  }
}

/** Reads a request from the control plane's request log; undefined when it is not there (yet). */
export class RequestLogClient {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(options: { baseUrl: string; internalToken: string; fetchImpl?: typeof fetch }) {
    this.#url = options.baseUrl.replace(/\/+$/, '');
    this.#token = options.internalToken;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async find(
    scope: { organizationId: string; projectId: string },
    requestId: string,
    timeoutMs = 3_000,
  ): Promise<RequestDetails | undefined> {
    const query = new URLSearchParams(scope).toString();
    const res = await this.#fetch(
      `${this.#url}/internal/requests/${encodeURIComponent(requestId)}?${query}`,
      {
        headers: { authorization: `Bearer ${this.#token}` },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`request log lookup failed with ${String(res.status)}`);
    return (await res.json()) as RequestDetails;
  }
}
