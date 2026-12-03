import { createLogger } from '@dirouter/shared';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { installRequestLog } from './log-path.js';

/** Runs requests through the real request log and returns what the logger wrote. */
async function logged(urls: { method: 'GET' | 'POST'; url: string; payload?: object }[]) {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'control-api',
    destination: { write: (line: string) => void lines.push(line) },
  });
  const app = Fastify();
  installRequestLog(app, logger);
  app.get('/api/v1/portal/oauth/callback', () => ({ ok: true }));
  app.post('/api/v1/portal/oauth/callback', () => ({ ok: true }));
  app.get('/api/v1/billing/payments/:provider/callback', () => ({ ok: true }));
  for (const request of urls) await app.inject(request);
  await app.close();
  return lines.join('');
}

describe('request log', () => {
  it('records the route pattern, never the query string, path values or body', async () => {
    const output = await logged([
      {
        method: 'GET',
        url: '/api/v1/portal/oauth/callback?code=SECRET-OAUTH-CODE&state=SECRET-STATE&mfaCode=246810',
      },
      {
        method: 'POST',
        url: '/api/v1/portal/oauth/callback',
        payload: { code: 'SECRET-OAUTH-CODE', mfaCode: '246810' },
      },
      {
        method: 'GET',
        url: '/api/v1/billing/payments/zarinpal/callback?Authority=SECRET-AUTHORITY',
      },
      { method: 'GET', url: '/api/v1/unknown?token=SECRET-UNMATCHED' },
    ]);
    expect(output).toContain('"route":"/api/v1/portal/oauth/callback"');
    expect(output).toContain('"route":"/api/v1/billing/payments/:provider/callback"');
    expect(output).toContain('"route":"/api/v1/unknown"');
    for (const secret of ['SECRET-', '246810', 'zarinpal']) expect(output).not.toContain(secret);
  });
});
