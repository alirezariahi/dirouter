/**
 * Swagger docs completeness (card 3.3): every operation has a response schema, and every write operation
 * has a body and a request schema. Runs without a DB (building the document needs no connection).
 */
import 'reflect-metadata';

import { generateKey } from '@dirouter/shared';
import { describe, expect, it } from 'vitest';

import { apiDocsEnabled, createApp } from './bootstrap.js';
import { envSchema } from './env.js';

// Actions that take no request body.
const NO_BODY = [
  '/revoke',
  '/discover',
  '/providers/{id}/balance',
  '/sync-catalog',
  '/logout',
  '/refresh',
  '/mfa/setup',
  '/webauthn/options',
  '/channels/{id}/test',
  '/mcp/servers/{id}/test',
  '/events/{id}/ack',
  '/security/rotate-key',
  '/sso/domains/{domain}/verify',
  '/payments/reconcile',
  '/portal/oidc/start',
  '/portal/verify-email/resend',
  '/invoices/generate',
  '/official-invoice',
  '/catalog-sync/run',
  '/catalog-sync/proposals/{id}/approve',
  '/catalog-sync/proposals/{id}/reject',
  '/billing/grants/expire',
  '/billing/referrals/settle',
];

describe('OpenAPI document', () => {
  it('documents every operation with request and response schemas', async () => {
    const app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'postgresql://x:y@127.0.0.1:1/none',
        VALKEY_URL: 'redis://127.0.0.1:1',
        MASTER_KEY: generateKey(),
        KEY_PEPPER: 'p'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
        API_DOCS_ENABLED: 'true',
      }),
    );
    await app.getHttpAdapter().getInstance().ready();
    const res = await app
      .getHttpAdapter()
      .getInstance()
      .inject({ method: 'GET', url: '/api/docs/openapi.json' });
    const doc = res.json<{
      paths: Record<
        string,
        Record<string, { responses?: Record<string, { content?: object }>; requestBody?: object }>
      >;
    }>();
    const missing: string[] = [];
    let operations = 0;
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        operations++;
        const responses = Object.entries(op.responses ?? {});
        if (
          !responses.some(
            ([code, r]) => code === '204' || (r.content && Object.keys(r.content).length > 0),
          )
        )
          missing.push(`${method} ${path}: response`);
        for (const name of [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))
          if (
            !(op as { parameters?: { in: string; name: string }[] }).parameters?.some(
              (p) => p.in === 'path' && p.name === name,
            )
          )
            missing.push(`${method} ${path}: path parameter ${String(name)}`);
        if (
          ['post', 'patch', 'put'].includes(method) &&
          !op.requestBody &&
          !NO_BODY.some((n) => path.includes(n))
        )
          missing.push(`${method} ${path}: body`);
      }
    }
    expect(operations).toBeGreaterThanOrEqual(60);
    expect(missing).toEqual([]);
    // Internal endpoints are not in the public document.
    expect(Object.keys(doc.paths).some((p) => p.startsWith('/internal'))).toBe(false);
    await app.close();
  }, 30_000);

  it('is served only when API_DOCS_ENABLED says so or NODE_ENV is explicitly development or test', async () => {
    const production = { NODE_ENV: 'production' } as const;
    expect(
      apiDocsEnabled({ NODE_ENV: 'production', API_DOCS_ENABLED: undefined }, production),
    ).toBe(false);
    // The schema turns an unset NODE_ENV into `development`; the process still has none.
    expect(apiDocsEnabled({ NODE_ENV: 'development', API_DOCS_ENABLED: undefined }, {})).toBe(
      false,
    );
    expect(
      apiDocsEnabled(
        { NODE_ENV: 'development', API_DOCS_ENABLED: undefined },
        { NODE_ENV: 'development' },
      ),
    ).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: 'production', API_DOCS_ENABLED: true }, production)).toBe(
      true,
    );
    expect(
      apiDocsEnabled({ NODE_ENV: 'test', API_DOCS_ENABLED: false }, { NODE_ENV: 'test' }),
    ).toBe(false);

    const app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'postgresql://x:y@127.0.0.1:1/none',
        VALKEY_URL: 'redis://127.0.0.1:1',
        MASTER_KEY: generateKey(),
        KEY_PEPPER: 'p'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
        API_DOCS_ENABLED: 'false',
      }),
    );
    const fastify = app.getHttpAdapter().getInstance();
    await fastify.ready();
    for (const url of ['/api/docs', '/api/docs/openapi.json'])
      expect((await fastify.inject({ method: 'GET', url })).statusCode).toBe(404);
    await app.close();
  }, 30_000);
});
