/**
 * Arithmetic of the status page and the SLOs (card 36.6); free of I/O.
 *
 * Availability is the share of health probes that succeeded. An SLO of 99.9% over a window allows
 * 0.1% of the window's probes to fail: that allowance is the error budget, and every failed probe
 * spends some of it.
 */
export type ComponentState = 'operational' | 'degraded' | 'outage' | 'unknown';
export type OverallState = 'operational' | 'degraded' | 'outage' | 'maintenance';

/** Probes of the last minutes decide the state a component is shown in. */
export const RECENT_MINUTES = 15;
/** Below this share of successful recent probes a component is shown as degraded. */
export const DEGRADED_BELOW = 0.9;

/** Failed probes in a row, up to now, that make an outage. */
export const OUTAGE_AFTER_FAILURES = 3;

/**
 * State of one credential from its recent probes. An outage is `OUTAGE_AFTER_FAILURES` failed
 * probes in a row up to now (or no success at all among two or more), so the page turns red a few
 * probes after the provider stops answering and one lost probe never announces an outage. Fewer
 * than 90% successful is degraded.
 */
export function stateFromRecent(recent: {
  samples: number;
  ok: number;
  /** Failed probes since the last successful one. */
  trailingFailures: number;
}): ComponentState {
  if (recent.samples <= 0) return 'unknown';
  if (recent.trailingFailures >= OUTAGE_AFTER_FAILURES) return 'outage';
  if (recent.ok === 0) return recent.samples >= 2 ? 'outage' : 'degraded';
  return recent.ok / recent.samples < DEGRADED_BELOW ? 'degraded' : 'operational';
}

const BEST_FIRST: ComponentState[] = ['operational', 'degraded', 'outage', 'unknown'];

/**
 * A provider is probed once per credential, and it serves requests as long as one credential
 * works: its state is the best state among its credentials.
 */
export function bestState(states: ComponentState[]): ComponentState {
  return BEST_FIRST.find((state) => states.includes(state)) ?? 'unknown';
}

export const uptimePercent = (ok: number, samples: number) =>
  samples > 0 ? Math.round((ok / samples) * 10_000) / 100 : null;

/** Worst state first; `maintenance` only comes from an incident. */
export function overallState(components: ComponentState[], activeImpacts: string[]): OverallState {
  if (components.includes('outage') || activeImpacts.some((i) => i === 'critical' || i === 'major'))
    return 'outage';
  if (components.includes('degraded') || activeImpacts.includes('minor')) return 'degraded';
  if (activeImpacts.includes('maintenance')) return 'maintenance';
  return 'operational';
}

export interface ErrorBudget {
  /** Measured availability over the window, 0–100; null without probes. */
  availabilityPercent: number | null;
  /** Probes that may fail before the objective is missed, and those that did. */
  allowedFailures: number;
  failures: number;
  /** Share of the budget still unspent, in percent; negative once the objective is missed. */
  remainingPercent: number | null;
  /** The same budget as time: minutes of downtime the window allows, and minutes used. */
  allowedDowntimeMinutes: number;
  usedDowntimeMinutes: number | null;
  /** How fast the budget burns: 1 spends exactly the whole budget over the window. */
  burnRate: number | null;
  status: 'no_data' | 'ok' | 'at_risk' | 'exhausted';
}

/** Less than this share of the budget left is "at risk". */
export const AT_RISK_BELOW_PERCENT = 25;
const round = (value: number, places = 2) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

export function errorBudget(input: {
  samples: number;
  failures: number;
  targetPercent: number;
  windowDays: number;
}): ErrorBudget {
  const allowedShare = Math.max(0, 1 - input.targetPercent / 100);
  const windowMinutes = input.windowDays * 1440;
  const allowedDowntimeMinutes = round(windowMinutes * allowedShare);
  if (input.samples <= 0)
    return {
      availabilityPercent: null,
      allowedFailures: 0,
      failures: 0,
      remainingPercent: null,
      allowedDowntimeMinutes,
      usedDowntimeMinutes: null,
      burnRate: null,
      status: 'no_data',
    };
  const failedShare = input.failures / input.samples;
  const allowedFailures = input.samples * allowedShare;
  // A 100% objective has no budget: any failure exhausts it.
  const remainingPercent =
    allowedFailures > 0
      ? round(((allowedFailures - input.failures) / allowedFailures) * 100)
      : input.failures > 0
        ? -100
        : 100;
  return {
    availabilityPercent: uptimePercent(input.samples - input.failures, input.samples),
    allowedFailures: round(allowedFailures),
    failures: input.failures,
    remainingPercent,
    allowedDowntimeMinutes,
    usedDowntimeMinutes: round(windowMinutes * failedShare),
    burnRate: allowedShare > 0 ? round(failedShare / allowedShare) : input.failures > 0 ? null : 0,
    status:
      remainingPercent <= 0
        ? 'exhausted'
        : remainingPercent < AT_RISK_BELOW_PERCENT
          ? 'at_risk'
          : 'ok',
  };
}

const xml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Control characters are not allowed in XML 1.0.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

export interface FeedItem {
  id: string;
  title: string;
  description: string;
  at: Date;
}

/** RSS 2.0 feed of incident updates, newest first. */
export function rssFeed(
  channel: { title: string; link: string; description: string },
  items: FeedItem[],
) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '  <channel>',
    `    <title>${xml(channel.title)}</title>`,
    `    <link>${xml(channel.link)}</link>`,
    `    <description>${xml(channel.description)}</description>`,
    ...items.map((item) =>
      [
        '    <item>',
        `      <guid isPermaLink="false">${xml(item.id)}</guid>`,
        `      <title>${xml(item.title)}</title>`,
        `      <link>${xml(channel.link)}</link>`,
        `      <description>${xml(item.description)}</description>`,
        `      <pubDate>${item.at.toUTCString()}</pubDate>`,
        '    </item>',
      ].join('\n'),
    ),
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}
