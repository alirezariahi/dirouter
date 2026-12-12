/**
 * Errors in the shape of each inbound API (card 4.9): the status code and body an OpenAI, Anthropic
 * or Gemini client expects, and the client-facing error for a failed upstream route.
 */
import type { InboundApi } from '@dirouter/contracts';
import type { ClassifiedError } from '@dirouter/providers';
import { DiRouterError, RateLimitError, UpstreamError } from '@dirouter/shared';
import type { FastifyReply } from 'fastify';

/** Longest provider message excerpt a client of the jobs APIs is shown. */
const MAX_UPSTREAM_DETAIL = 200;
/** Longest provider message a chat client is shown (a validation error can be long). */
const MAX_CHAT_DETAIL = 1_000;
/**
 * Key-shaped tokens and account ids a provider may echo in an error (`Incorrect API key provided:
 * sk-abc***xyz`, `organization org-...`): never shown to the client.
 */
const SECRET_LIKE =
  /\b(?:sk|rk|pk|org|proj|acct|sess)[-_][\w*.-]{4,}|[\w-]*\*{3,}[\w-]*|\b[A-Za-z0-9_-]{32,}\b/gi;

/** A provider's error text as a client may see it: no key-shaped tokens or ids, one short line. */
export function clientSafeDetail(message: string, max = MAX_UPSTREAM_DETAIL): string {
  const clean = message.replace(SECRET_LIKE, '[redacted]').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * The client-facing error of a failed route. Provider text reaches the client without key-shaped
 * tokens or account ids. A refused credential, or a credential token exchange that failed, gets a
 * generic message: the provider's text names keys and accounts, and a token call's network error
 * names the token endpoint's address. The details stay in the server log.
 */
export function toClientError(error: ClassifiedError | undefined, reason: string): DiRouterError {
  if (!error)
    return new UpstreamError('no_available_provider', {
      message: 'No provider could serve the request',
    });
  const detail = clientSafeDetail(error.message, MAX_CHAT_DETAIL);
  switch (error.class) {
    case 'rate_limit':
      return new RateLimitError({
        message: detail,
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
      return new UpstreamError('upstream_overloaded', { message: detail });
    case 'bad_request':
    case 'content_filter':
      return new DiRouterError('invalid_request', {
        message: detail,
        status: error.status ?? 400,
      });
    case 'context_length':
      return new DiRouterError('context_length_exceeded', { message: detail });
    default:
      return new UpstreamError('upstream_error', {
        message:
          reason === 'budget'
            ? 'Upstream unavailable (retry budget exhausted)'
            : error.class === 'auth'
              ? 'The upstream provider refused the credential'
              : detail,
        ...(error.status !== undefined ? { upstreamStatus: error.status } : {}),
      });
  }
}

export function sendError(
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
