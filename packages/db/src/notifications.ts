/**
 * Customer notifications (card 36.2): the event types, the channels and how the stored preferences
 * are read. Shared by control-api (settings and inbox) and the worker (detection and delivery).
 */
export const NOTIFY_EVENTS = [
  'low_balance',
  'price_change',
  'deprecation',
  'new_model',
  'budget_threshold',
] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

/** Outside channels; the portal inbox receives every enabled event without being listed. */
export const NOTIFY_CHANNELS = ['email', 'webhook', 'telegram'] as const;
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number];

export interface EventPreference {
  /** Off: the event is not recorded at all, not even in the inbox. */
  enabled: boolean;
  channels: NotifyChannel[];
}
export type EventPreferences = Record<NotifyEvent, EventPreference>;

/**
 * The stored `events` JSON as complete preferences. Anything missing or malformed falls back to
 * the default: the event is on and goes to the inbox only.
 */
export function readEventPreferences(stored: unknown): EventPreferences {
  const source =
    stored !== null && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const out = {} as EventPreferences;
  for (const event of NOTIFY_EVENTS) {
    const raw = source[event];
    const entry = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const channels = Array.isArray(entry.channels) ? entry.channels : [];
    out[event] = {
      enabled: entry.enabled !== false,
      channels: NOTIFY_CHANNELS.filter((channel) => channels.includes(channel)),
    };
  }
  return out;
}
