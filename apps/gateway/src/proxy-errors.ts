/**
 * Errors in the shape of each inbound API (card 4.9): the status code and body an OpenAI, Anthropic
 * or Gemini client expects, and the client-facing error for a failed upstream route.
 */
import type { InboundApi } from '@dirouter/contracts';
import type { ClassifiedError } from '@dirouter/providers';
import { DiRouterError, RateLimitError, UpstreamError } from '@dirouter/shared';
import type { FastifyReply } from 'fastify';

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
