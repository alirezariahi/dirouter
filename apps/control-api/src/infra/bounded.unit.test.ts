import { describe, expect, it } from 'vitest';

import { within } from './bounded.js';

describe('within', () => {
  it('answers true when the work finishes in time', async () => {
    expect(await within(Promise.resolve(), 1_000)).toBe(true);
  });

  it('stops waiting at the deadline when the work never finishes', async () => {
    const started = Date.now();
    expect(await within(new Promise(() => undefined), 50)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
