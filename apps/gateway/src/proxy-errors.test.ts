/** The client-facing error of a failed chat route: no keys, account ids or internal addresses. */
import { classified } from '@dirouter/providers';
import { describe, expect, it } from 'vitest';

import { toClientError } from './proxy-errors.js';

describe('client errors of a failed route', () => {
  it('a refused credential or a failed token exchange gets a generic message', () => {
    for (const message of [
      'Incorrect API key provided: sk-proj-abc1********************wxyz.',
      'credential token refresh failed: token endpoint unreachable: connect ECONNREFUSED 10.1.2.3:8443',
      'credential token refresh failed: token endpoint returned 404 http_404',
    ]) {
      const error = toClientError(
        { ...classified('auth', { message, status: 401 }), credentialAction: 'cooldown' },
        'exhausted',
      );
      expect(error.message).toBe('The upstream provider refused the credential');
      expect(JSON.stringify(error.toOpenAI())).not.toMatch(/sk-proj|10\.1\.2\.3|token endpoint/);
    }
  });

  it('provider text in other errors reaches the client without key-shaped tokens or ids', () => {
    const leaky =
      'Organization org-AbCdEf123456 has no access to model x with key sk-live-0123456789abcdef';
    for (const kind of [
      'bad_request',
      'server',
      'not_found',
      'overloaded',
      'rate_limit',
    ] as const) {
      const error = toClientError(classified(kind, { message: leaky, status: 400 }), 'exhausted');
      expect(error.message).toContain('has no access to model x');
      expect(error.message).not.toMatch(/org-AbCdEf|sk-live/);
      expect(error.message).toContain('[redacted]');
    }
    // Network errors stay generic as before.
    expect(
      toClientError(classified('connection', { message: 'ECONNREFUSED 10.0.0.1:443' }), 'x')
        .message,
    ).toBe('Could not connect to the upstream provider');
  });
});
