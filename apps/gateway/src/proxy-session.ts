/**
 * Conversation and session state of the hot path: `/v1/responses` continuation with
 * `previous_response_id` (card 11.2) and the session identity sticky combos pin on (card 12.4).
 */
import { createHash } from 'node:crypto';

import type {
  CanonicalRequest,
  CanonicalResponse,
  InboundApi,
  VirtualKeyConfig,
} from '@dirouter/contracts';
import { DiRouterError } from '@dirouter/shared';
import type { FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';

import type { LoadedConfig } from './config-store.js';
import type { ProxyDeps } from './proxy-deps.js';

/**
 * `/v1/responses` conversation continuation (card 11.2): previous turn state lives in Valkey,
 * keyed by the public response id. Expired or unknown ids are an explicit client error.
 * Undefined when the request continues nothing; otherwise the request with the earlier turns in
 * front of its own, or the error the client gets.
 */
export function continueConversation(
  deps: ProxyDeps,
  api: InboundApi,
  body: unknown,
  key: VirtualKeyConfig,
  canonical: CanonicalRequest,
): Promise<CanonicalRequest | DiRouterError> | undefined {
  if (api !== 'openai.responses' || !deps.stateRedis) return undefined;
  const previous = (body as { previous_response_id?: unknown } | undefined)?.previous_response_id;
  if (typeof previous !== 'string' || previous.length === 0) return undefined;
  return loadConversation(deps.stateRedis, previous, key, canonical);
}

async function loadConversation(
  stateRedis: Redis,
  previous: string,
  key: VirtualKeyConfig,
  canonical: CanonicalRequest,
): Promise<CanonicalRequest | DiRouterError> {
  try {
    const raw = await stateRedis.get(`resp:${previous}`);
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
      return { ...canonical, messages: [...stored.messages, ...canonical.messages] };
    return canonical;
  } catch (error) {
    return error instanceof DiRouterError
      ? error
      : new DiRouterError('invalid_request', {
          message: 'previous response state is unreadable',
          param: 'previous_response_id',
        });
  }
}

/**
 * `/v1/responses` previous_response_id state (card 11.2): best effort, 7 days, and bound to the
 * project so no other tenant can continue (or read back) the conversation. Callers skip it under
 * zero data retention and for `store: false`.
 */
export function storeResponseState(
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

/**
 * Sticky sessions (card 12.4): the configured header (default x-dirouter-session) identifies a
 * conversation; the pin is per key so two keys never share a target.
 */
export function sessionKeyFor(
  config: LoadedConfig,
  keyId: string,
  headers: FastifyRequest['headers'],
  canonical: CanonicalRequest,
): string | undefined {
  const affinity = config.snapshot.settings.sessionAffinity;
  const affinityHeader = affinity?.enabled ? headers[affinity.header.toLowerCase()] : undefined;
  // Without the header, the stable prompt prefix (system prompt + first message) identifies the
  // conversation: agent CLIs resend it unchanged on every turn, which is exactly the part the
  // upstream prompt cache keys on.
  return typeof affinityHeader === 'string' && affinityHeader.length <= 200
    ? `${keyId}:${affinityHeader}`
    : affinity?.enabled
      ? promptPrefixSessionKey(keyId, canonical)
      : undefined;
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
