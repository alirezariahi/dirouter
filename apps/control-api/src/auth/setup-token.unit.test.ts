import { describe, expect, it } from 'vitest';

import { setupToken, setupTokenMatches } from './setup-token.js';

const INTERNAL_TOKEN = 'i'.repeat(32);

describe('setup token', () => {
  it('is not needed outside production unless SETUP_TOKEN is set', () => {
    expect(setupToken({ NODE_ENV: 'development', INTERNAL_TOKEN, SETUP_TOKEN: undefined })).toBe(
      undefined,
    );
    expect(
      setupToken({ NODE_ENV: 'test', INTERNAL_TOKEN, SETUP_TOKEN: 'given-token-123456' }),
    ).toBe('given-token-123456');
  });

  it('in production is derived from INTERNAL_TOKEN, the same on every replica, and not the secret itself', () => {
    const a = setupToken({ NODE_ENV: 'production', INTERNAL_TOKEN, SETUP_TOKEN: undefined });
    const b = setupToken({ NODE_ENV: 'production', INTERNAL_TOKEN, SETUP_TOKEN: undefined });
    expect(a).toBe(b);
    expect(a).toMatch(/^[\w-]{32}$/);
    expect(a).not.toContain('iiii');
    expect(
      setupToken({
        NODE_ENV: 'production',
        INTERNAL_TOKEN: 'k'.repeat(32),
        SETUP_TOKEN: undefined,
      }),
    ).not.toBe(a);
  });

  it('compares exactly, ignoring surrounding blanks from a copy and paste', () => {
    expect(setupTokenMatches('abc-123', ' abc-123\n')).toBe(true);
    expect(setupTokenMatches('abc-123', 'abc-124')).toBe(false);
    expect(setupTokenMatches('abc-123', 'abc-1234')).toBe(false);
    expect(setupTokenMatches('abc-123', undefined)).toBe(false);
  });
});
