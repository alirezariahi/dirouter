import { describe, expect, it } from 'vitest';

import { bestState, errorBudget, overallState, rssFeed, stateFromRecent } from './error-budget.js';

describe('component state from recent probes', () => {
  it('calls three failed probes in a row an outage, and one lost probe nothing worse than degraded', () => {
    expect(stateFromRecent({ samples: 0, ok: 0, trailingFailures: 0 })).toBe('unknown');
    expect(stateFromRecent({ samples: 1, ok: 0, trailingFailures: 1 })).toBe('degraded');
    expect(stateFromRecent({ samples: 2, ok: 0, trailingFailures: 2 })).toBe('outage');
    // Healthy for ten minutes, then three failures: an outage now, whatever the ratio says.
    expect(stateFromRecent({ samples: 13, ok: 10, trailingFailures: 3 })).toBe('outage');
    expect(stateFromRecent({ samples: 10, ok: 8, trailingFailures: 0 })).toBe('degraded');
    expect(stateFromRecent({ samples: 10, ok: 9, trailingFailures: 1 })).toBe('operational');
    expect(stateFromRecent({ samples: 10, ok: 10, trailingFailures: 0 })).toBe('operational');
  });

  it('a provider is as healthy as its best credential', () => {
    expect(bestState(['outage', 'operational'])).toBe('operational');
    expect(bestState(['outage', 'degraded'])).toBe('degraded');
    expect(bestState(['outage', 'unknown'])).toBe('outage');
    expect(bestState([])).toBe('unknown');
  });

  it('the page shows the worst of its components and active incidents', () => {
    expect(overallState(['operational', 'unknown'], [])).toBe('operational');
    expect(overallState(['operational', 'degraded'], [])).toBe('degraded');
    expect(overallState(['degraded', 'outage'], [])).toBe('outage');
    expect(overallState(['operational'], ['minor'])).toBe('degraded');
    expect(overallState(['operational'], ['major'])).toBe('outage');
    expect(overallState(['operational'], ['maintenance'])).toBe('maintenance');
    expect(overallState(['degraded'], ['maintenance'])).toBe('degraded');
  });
});

describe('error budget', () => {
  it('a 99.9% objective over 30 days allows 43.2 minutes and 0.1% of the probes', () => {
    const budget = errorBudget({
      samples: 10_000,
      failures: 4,
      targetPercent: 99.9,
      windowDays: 30,
    });
    expect(budget).toMatchObject({
      availabilityPercent: 99.96,
      allowedFailures: 10,
      failures: 4,
      remainingPercent: 60,
      allowedDowntimeMinutes: 43.2,
      usedDowntimeMinutes: 17.28,
      burnRate: 0.4,
      status: 'ok',
    });
  });

  it('warns when little is left and reports a missed objective as a negative budget', () => {
    expect(
      errorBudget({ samples: 10_000, failures: 8, targetPercent: 99.9, windowDays: 30 }),
    ).toMatchObject({ remainingPercent: 20, status: 'at_risk' });
    expect(
      errorBudget({ samples: 10_000, failures: 25, targetPercent: 99.9, windowDays: 30 }),
    ).toMatchObject({ remainingPercent: -150, burnRate: 2.5, status: 'exhausted' });
  });

  it('has no budget to report without probes, and none to spend at 100%', () => {
    expect(
      errorBudget({ samples: 0, failures: 0, targetPercent: 99, windowDays: 7 }),
    ).toMatchObject({ availabilityPercent: null, remainingPercent: null, status: 'no_data' });
    expect(
      errorBudget({ samples: 100, failures: 0, targetPercent: 100, windowDays: 7 }),
    ).toMatchObject({ remainingPercent: 100, allowedDowntimeMinutes: 0, status: 'ok' });
    expect(
      errorBudget({ samples: 100, failures: 1, targetPercent: 100, windowDays: 7 }),
    ).toMatchObject({ remainingPercent: -100, status: 'exhausted' });
  });
});

describe('incident feed', () => {
  it('is RSS 2.0 with escaped text', () => {
    const feed = rssFeed(
      { title: 'Status', link: 'https://portal.example.test/status', description: 'Incidents' },
      [
        {
          id: 'inu_1',
          title: '[resolved] Errors on <gpt> & friends',
          description: 'Fixed "it"',
          at: new Date('2026-12-01T10:00:00Z'),
        },
      ],
    );
    expect(feed).toContain('<rss version="2.0">');
    expect(feed).toContain('<title>[resolved] Errors on &lt;gpt&gt; &amp; friends</title>');
    expect(feed).toContain('<description>Fixed &quot;it&quot;</description>');
    expect(feed).toContain('<pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>');
    expect(feed).toContain('<guid isPermaLink="false">inu_1</guid>');
  });
});
