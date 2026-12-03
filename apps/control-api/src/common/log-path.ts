import type { Logger } from '@dirouter/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * What the logs record of a request's address: the route pattern (`/api/v1/portal/oauth/callback`,
 * `/api/v1/orgs/:orgId/keys`), never the query string or the concrete path. OAuth codes and
 * states, payment callback references, invite or reset tokens and the like travel in the query,
 * and the logs are read by more people and kept longer than the request itself.
 * An unmatched request keeps its path without the query.
 */
export function logPath(request: Pick<FastifyRequest, 'url' | 'routeOptions'>): string {
  return request.routeOptions.url ?? request.url.split('?')[0] ?? '';
}

/** One `request` line per response: id, method, route pattern, status and duration. */
export function installRequestLog(fastify: FastifyInstance, logger: Logger): void {
  fastify.addHook('onResponse', async (request, reply) => {
    logger.info(
      {
        requestId: request.id,
        method: request.method,
        // Never the query string: it carries OAuth codes, payment references and the like.
        route: logPath(request),
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
      },
      'request',
    );
  });
}
