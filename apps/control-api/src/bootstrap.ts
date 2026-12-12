import 'reflect-metadata';

import fastifyCookie from '@fastify/cookie';
import { createLogger, type Logger, prefixedId, ssrfGuardEnforced } from '@dirouter/shared';
import { RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';

import { AppModule } from './app.module.js';
import { installRequestLog, logPath } from './common/log-path.js';
import { ProblemFilter } from './common/problem.filter.js';
import { SnapshotService } from './snapshot/snapshot.service.js';
import { ValkeyService } from './infra/valkey.service.js';
import { installControlApiMetrics } from './metrics.js';
import type { Env } from './env.js';
import type { IncomingMessage } from 'node:http';

export const API_PREFIX = 'api/v1';

export async function createApp(
  env: Env,
  logger: Logger = createLogger({ service: 'control-api', level: env.LOG_LEVEL }),
) {
  const adapter = new FastifyAdapter({
    // Only the configured proxies may name the client (TRUST_PROXY, default one hop: Traefik).
    trustProxy: env.TRUST_PROXY,
    bodyLimit: 1024 * 1024,
    // End-user ids (card 33.2) are path parameters of up to 256 characters, URL-encoded.
    routerOptions: { maxParamLength: 1024 },
    genReqId: (req: IncomingMessage) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && /^[\w.-]{1,128}$/.test(incoming)
        ? incoming
        : prefixedId('req');
    },
  });
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env, logger),
    adapter,
    // rawBody: signed webhooks (Stripe, card 19.2) are verified over the exact bytes received.
    { logger: false, rawBody: true },
  );

  await app.register(fastifyCookie);
  const fastify = app.getHttpAdapter().getInstance();
  // SCIM clients send application/scim+json (card 22.1); form posts (SAML) use Nest's parser.
  fastify.addContentTypeParser(
    'application/scim+json',
    { parseAs: 'string', bodyLimit: 1024 * 1024 },
    (_req, body, done) => {
      try {
        done(null, JSON.parse(String(body)) as unknown);
      } catch {
        done(Object.assign(new Error('invalid JSON'), { statusCode: 400 }), undefined);
      }
    },
  );
  fastify.addHook('onSend', async (request, reply) => {
    void reply.header('x-request-id', request.id);
  });
  // Every successful change to the organization configuration rebuilds the gateway snapshot (card 3.9).
  const snapshots = app.get(SnapshotService);
  fastify.addHook('onResponse', async (request, reply) => {
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      request.url.startsWith(`/${API_PREFIX}/orgs/`) &&
      reply.statusCode < 400
    )
      snapshots.schedule(`${request.method} ${logPath(request)}`);
  });
  installRequestLog(fastify, logger);

  app.setGlobalPrefix(API_PREFIX, {
    exclude: [
      { path: 'healthz', method: RequestMethod.GET },
      { path: 'readyz', method: RequestMethod.GET },
      { path: 'metrics', method: RequestMethod.GET },
      { path: 'internal/(.*)', method: RequestMethod.ALL },
    ],
  });
  app.useGlobalFilters(new ProblemFilter(logger));
  app.enableCors({
    // The dashboard and the self-service portal (card 19.5) call this API from the browser.
    origin: [...env.DASHBOARD_ORIGIN.split(','), new URL(env.PUBLIC_PORTAL_URL).origin]
      .map((o) => o.trim())
      .filter(Boolean),
    credentials: true,
    exposedHeaders: ['x-request-id', 'etag'],
  });
  app.enableShutdownHooks();

  if (apiDocsEnabled(env)) {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('DiRouter control-api')
        .setDescription('DiRouter management API. All errors use application/problem+json.')
        .setVersion('1')
        .addBearerAuth()
        .build(),
    );
    declarePathParameters(document);
    SwaggerModule.setup('api/docs', app, document, { jsonDocumentUrl: 'api/docs/openapi.json' });
  }
  const metrics = installControlApiMetrics(fastify, app.get(ValkeyService).client, logger);
  fastify.addHook('onClose', async () => {
    await metrics.close();
  });

  return app;
}

/**
 * Whether /api/docs (the Swagger UI and the OpenAPI document) is served. It maps the whole
 * management API for anyone who reaches the host, so it is opt-in: `API_DOCS_ENABLED` decides,
 * and when it is unset only an explicit development or test environment serves it (the same rule
 * as `ssrfGuardEnforced`: an unset or unknown NODE_ENV counts as production).
 */
export function apiDocsEnabled(
  env: Pick<Env, 'API_DOCS_ENABLED' | 'NODE_ENV'>,
  environment: { NODE_ENV?: string | undefined } = process.env,
): boolean {
  return env.API_DOCS_ENABLED ?? !ssrfGuardEnforced(env.NODE_ENV, environment);
}

/**
 * Path parameters (`{orgId}`, `{id}`, etc.) are added to each operation from the route pattern so the document
 * is valid for client generation (orval), without duplicate ApiParam on each route.
 */
function declarePathParameters(document: OpenAPIObject) {
  for (const [path, item] of Object.entries(document.paths)) {
    const names = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '');
    if (names.length === 0) continue;
    for (const op of Object.values(item as Record<string, { parameters?: object[] }>)) {
      const params = (op.parameters ??= []);
      for (const name of names) {
        if (
          !params.some(
            (p) =>
              (p as { in?: string; name?: string }).in === 'path' &&
              (p as { name?: string }).name === name,
          )
        )
          params.push({ name, in: 'path', required: true, schema: { type: 'string' } });
      }
    }
  }
}
