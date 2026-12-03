/**
 * Customer notifications (card 36.2): what happened, who is told, and how.
 *
 * Every run detects events by comparing the database with what was announced before, so an event
 * is found whichever way the change was made (dashboard, API, catalog sync):
 * - `price_change`: the sale price of a public model differs from `model_notice_states`. Told to
 *   the customers who used that model in the last `USAGE_LOOKBACK_DAYS` days, and only to them.
 * - `deprecation`: a public model got a retirement date (or a different one). Same audience.
 * - `new_model`: a public model with no state row yet. Told to every customer. The very first run
 *   only records the models that already exist, so installing this feature announces nothing.
 * - `low_balance`: a customer's wallet is at or below the threshold they chose. One notice per
 *   dip: the next one needs the balance to rise above the threshold first.
 * - `budget_threshold`: a budget of the customer crossed one of its alert thresholds (the gateway
 *   reports it and `processBudgetAlerts` records it in the audit log).
 *
 * Each notification is a row in the customer's portal inbox. The unique (organization, dedup key)
 * makes an event notify an organization once, however often the run repeats. Channels the
 * customer chose (email, webhook, Telegram) are delivered afterwards and retried on the next runs,
 * at most `MAX_ATTEMPTS` times; the inbox row exists either way.
 *
 * - email goes to the verified addresses of the organization's owners, never to a typed address;
 * - a webhook is a JSON POST signed over its time, delivery id and body
 *   (`signedWebhookHeaders`), through the outbound URL policy of alert channels and sent to the
 *   address the policy checked (`safePost`);
 * - Telegram is sent by the operator's bot (`NOTIFY_TELEGRAM_BOT_TOKEN`) to the customer's chat.
 */
import { createHash } from 'node:crypto';

import {
  fromUnits,
  type NotifyChannel,
  type NotifyEvent,
  type Prisma,
  type PrismaClient,
  readEventPreferences,
  toUnits,
} from '@dirouter/db';
import { type Logger, prefixedId } from '@dirouter/shared';
import type { Mailer } from '@dirouter/shared/mail';

import {
  type PinnedPost,
  safePost,
  signedWebhookHeaders,
  type UrlPolicyOptions,
} from './alerts.js';

/** A customer "used" a model if it has usage of it within this many days. */
export const USAGE_LOOKBACK_DAYS = 90;
export const MAX_ATTEMPTS = 5;
/** Budget events older than this were either notified already or are no longer news. */
const BUDGET_LOOKBACK_MS = 6 * 3_600_000;
const DAY_MS = 86_400_000;

export interface NotificationDeps {
  db: PrismaClient;
  logger: Logger;
  now?: (() => number) | undefined;
  mailer?: Mailer | undefined;
  /** Injected for tests; defaults to global fetch. Used for Telegram, an address we choose. */
  fetchImpl?: typeof fetch | undefined;
  /** The request of a webhook delivery (pinned to the checked address); injected for tests. */
  postPinned?: PinnedPost | undefined;
  /** The operator's Telegram bot; without it Telegram deliveries fail with a clear error. */
  telegramBotToken?: string | undefined;
  urlPolicy?: UrlPolicyOptions | undefined;
  /** Link to the portal's inbox, added to emails and Telegram messages. */
  portalUrl?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface Notice {
  type: NotifyEvent;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  dedupKey: string;
}

export interface SalePrices {
  inputPerMTok?: string;
  outputPerMTok?: string;
  cacheReadPerMTok?: string;
  perRequestUsd?: string;
}

interface PricedModel {
  inputPrice: { toFixed(digits: number): string };
  outputPrice: { toFixed(digits: number): string };
  cacheReadPrice: { toFixed(digits: number): string } | null;
  saleMultiplier: { toFixed(digits: number): string };
  salePerRequestUsd: { toFixed(digits: number): string } | null;
}

const scale = (perMTok: string, multiplier: string) =>
  fromUnits((toUnits(perMTok) * toUnits(multiplier) + 50_000_000n) / 100_000_000n);

/** The list price customers see, the same arithmetic as the portal's market. */
export function salePrices(model: PricedModel): SalePrices {
  if (model.salePerRequestUsd) return { perRequestUsd: model.salePerRequestUsd.toFixed(8) };
  const multiplier = model.saleMultiplier.toFixed(8);
  return {
    inputPerMTok: scale(model.inputPrice.toFixed(8), multiplier),
    outputPerMTok: scale(model.outputPrice.toFixed(8), multiplier),
    ...(model.cacheReadPrice
      ? { cacheReadPerMTok: scale(model.cacheReadPrice.toFixed(8), multiplier) }
      : {}),
  };
}

const PRICE_LABELS: [keyof SalePrices, string][] = [
  ['inputPerMTok', 'input per million tokens'],
  ['outputPerMTok', 'output per million tokens'],
  ['cacheReadPerMTok', 'cached input per million tokens'],
  ['perRequestUsd', 'per request'],
];
const usd = (value: string | undefined) =>
  value === undefined ? 'not set' : `$${value.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')}`;

/** One line per price that changed: `input per million tokens: $2 → $3`. */
export function priceChangeLines(before: SalePrices, after: SalePrices): string[] {
  return PRICE_LABELS.filter(([key]) => before[key] !== after[key]).map(
    ([key, label]) => `${label}: ${usd(before[key])} → ${usd(after[key])}`,
  );
}

const day = (value: Date | null) => (value ? value.toISOString().slice(0, 10) : null);
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const asPrices = (value: unknown): SalePrices =>
  value !== null && typeof value === 'object' ? value : {};

/**
 * Writes the notice to the inbox of each organization that has the event enabled, with the outside
 * channels it chose and can use. Returns how many rows were new.
 */
export async function notify(
  deps: NotificationDeps,
  organizationIds: string[],
  notice: Notice,
): Promise<number> {
  const ids = [...new Set(organizationIds)];
  if (ids.length === 0) return 0;
  const preferences = await deps.db.notificationPreference.findMany({
    where: { organizationId: { in: ids } },
  });
  const byOrg = new Map(preferences.map((p) => [p.organizationId, p]));
  const rows = ids.flatMap((organizationId) => {
    const stored = byOrg.get(organizationId);
    const preference = readEventPreferences(stored?.events)[notice.type];
    if (!preference.enabled) return [];
    const usable: Record<NotifyChannel, boolean> = {
      email: true,
      webhook: Boolean(stored?.webhookUrl),
      telegram: Boolean(stored?.telegramChatId),
    };
    return [
      {
        id: prefixedId('ntf'),
        organizationId,
        type: notice.type,
        title: notice.title,
        body: notice.body,
        ...(notice.data ? { data: notice.data as Prisma.InputJsonValue } : {}),
        dedupKey: notice.dedupKey,
        pendingChannels: preference.channels.filter((channel) => usable[channel]),
      },
    ];
  });
  if (rows.length === 0) return 0;
  return (await deps.db.customerNotification.createMany({ data: rows, skipDuplicates: true }))
    .count;
}

/** Customer organizations with usage of the model in the lookback window. */
async function customersWhoUsed(
  deps: NotificationDeps,
  model: { slug: string; providerId: string },
  now: number,
): Promise<string[]> {
  const since = new Date(now - USAGE_LOOKBACK_DAYS * DAY_MS);
  const rows = await deps.db.$queryRaw<{ organization_id: string }[]>`
    SELECT DISTINCT u."organization_id"
    FROM "usage_daily" u
    JOIN "organizations" o ON o."id" = u."organization_id"
    WHERE u."model_slug" = ${model.slug} AND u."provider_id" = ${model.providerId}
      AND u."bucket" >= ${since}::date
      AND NOT o."is_platform" AND o."deleted_at" IS NULL`;
  return rows.map((row) => row.organization_id);
}

/** New public models, price changes and retirement dates. */
export async function scanModelEvents(deps: NotificationDeps): Promise<number> {
  const { db } = deps;
  const now = (deps.now ?? Date.now)();
  const platform = await db.organization.findFirst({
    where: { isPlatform: true, deletedAt: null },
    select: { id: true },
  });
  if (!platform) return 0;
  const [models, states] = await Promise.all([
    db.model.findMany({
      where: { organizationId: platform.id, isPublic: true, enabled: true, deletedAt: null },
      orderBy: { slug: 'asc' },
    }),
    db.modelNoticeState.findMany(),
  ]);
  const stateOf = new Map(states.map((s) => [s.modelId, s]));
  // Nothing announced yet: the models that already exist are not news.
  const firstRun = states.length === 0;
  let customers: string[] | undefined;
  const allCustomers = async () =>
    (customers ??= (
      await db.organization.findMany({
        where: { isPlatform: false, deletedAt: null },
        select: { id: true },
      })
    ).map((o) => o.id));
  const today = new Date(now).toISOString().slice(0, 10);
  let created = 0;

  for (const model of models) {
    const prices = salePrices(model);
    const retires = day(model.deprecationDate);
    const state = stateOf.get(model.id);
    const record = () =>
      db.modelNoticeState.upsert({
        where: { modelId: model.id },
        create: {
          modelId: model.id,
          slug: model.slug,
          prices: prices as Prisma.InputJsonValue,
          deprecationDate: model.deprecationDate,
        },
        update: {
          slug: model.slug,
          prices: prices as Prisma.InputJsonValue,
          deprecationDate: model.deprecationDate,
        },
      });
    if (!state) {
      if (!firstRun)
        created += await notify(deps, await allCustomers(), {
          type: 'new_model',
          title: `New model: ${model.slug}`,
          body: [
            `${model.displayName ?? model.slug} is now available.`,
            ...PRICE_LABELS.flatMap(([key, label]) =>
              prices[key] === undefined ? [] : [`${label}: ${usd(prices[key])}`],
            ),
          ].join('\n'),
          data: { model: model.slug, prices },
          dedupKey: `new_model:${model.id}`,
        });
      await record();
      continue;
    }
    const before = asPrices(state.prices);
    const lines = priceChangeLines(before, prices);
    const dateDiffers = retires !== day(state.deprecationDate);
    if (lines.length === 0 && !dateDiffers) continue;
    // A date that was removed is recorded, but only a new date is news.
    const retiresChanged = dateDiffers && retires !== null;
    const audience =
      lines.length > 0 || retiresChanged ? await customersWhoUsed(deps, model, now) : [];
    if (lines.length > 0)
      created += await notify(deps, audience, {
        type: 'price_change',
        title: `Price change: ${model.slug}`,
        body: [`The price of ${model.slug} has changed.`, ...lines].join('\n'),
        data: { model: model.slug, before, after: prices },
        // The day keeps a later change back to an earlier price from being taken for a repeat.
        dedupKey: `price_change:${model.id}:${today}:${digest(prices)}`,
      });
    if (retiresChanged)
      created += await notify(deps, audience, {
        type: 'deprecation',
        title: `Model retirement: ${model.slug}`,
        body: `${model.slug} will be retired on ${retires}. Move your requests to another model before that date.`,
        data: { model: model.slug, deprecationDate: retires },
        dedupKey: `deprecation:${model.id}:${retires}`,
      });
    await record();
  }
  return created;
}

/** Wallets at or below their owner's threshold; one notice per dip. */
export async function scanLowBalance(deps: NotificationDeps): Promise<number> {
  const { db } = deps;
  const now = new Date((deps.now ?? Date.now)());
  // Back above the threshold: the next dip notifies again.
  await db.$executeRaw`
    UPDATE "notification_preferences" p SET "low_balance_notified_at" = NULL
    FROM "wallets" w
    WHERE w."organization_id" = p."organization_id"
      AND p."low_balance_notified_at" IS NOT NULL
      AND (p."low_balance_usd" IS NULL OR w."balance_usd" > p."low_balance_usd")`;
  // The claim and the read are one statement, so two workers cannot both notify the same dip.
  const low = await db.$queryRaw<
    { organization_id: string; balance_usd: unknown; low_balance_usd: unknown }[]
  >`
    UPDATE "notification_preferences" p SET "low_balance_notified_at" = ${now}
    FROM "wallets" w
    WHERE w."organization_id" = p."organization_id"
      AND p."low_balance_usd" IS NOT NULL AND p."low_balance_notified_at" IS NULL
      AND w."balance_usd" <= p."low_balance_usd"
    RETURNING p."organization_id", w."balance_usd"::text, p."low_balance_usd"::text`;
  let created = 0;
  for (const row of low) {
    const balance = String(row.balance_usd);
    const threshold = String(row.low_balance_usd);
    created += await notify(deps, [row.organization_id], {
      type: 'low_balance',
      title: 'Low balance',
      body: `Your balance is ${usd(balance)}, at or below your threshold of ${usd(threshold)}. Top up to keep your requests going.`,
      data: { balanceUsd: balance, thresholdUsd: threshold },
      dedupKey: `low_balance:${now.toISOString()}`,
    });
  }
  return created;
}

/** A budget amount as the gateway reported it: US dollars, or a number of tokens. */
function amount(value: unknown, kind: unknown): string {
  if (typeof value !== 'string' || value === '') return '?';
  return kind === 'tokens' ? `${value} tokens` : usd(value);
}

/** Budget thresholds the gateway reported (audit action `budget.threshold_crossed`). */
export async function scanBudgetEvents(deps: NotificationDeps): Promise<number> {
  const { db } = deps;
  const since = new Date((deps.now ?? Date.now)() - BUDGET_LOOKBACK_MS);
  const events = await db.auditLog.findMany({
    where: {
      action: 'budget.threshold_crossed',
      createdAt: { gte: since },
      organization: { isPlatform: false, deletedAt: null },
    },
    orderBy: { createdAt: 'asc' },
    take: 500,
  });
  let created = 0;
  for (const event of events) {
    const diff = (event.diff ?? {}) as Record<string, unknown>;
    const threshold = typeof diff.threshold === 'number' ? diff.threshold : undefined;
    const scope = typeof diff.scope === 'string' ? diff.scope : 'budget';
    const period = typeof diff.period === 'string' ? diff.period : '';
    created += await notify(deps, [event.organizationId], {
      type: 'budget_threshold',
      title:
        threshold === undefined
          ? 'Budget threshold reached'
          : `Budget at ${String(threshold)}% of its limit`,
      body: `A ${period ? `${period} ` : ''}budget (${scope}) reached ${
        threshold === undefined ? 'an alert threshold' : `${String(threshold)}%`
      }: ${amount(diff.spent, diff.kind)} of ${amount(diff.limit, diff.kind)} spent.`,
      data: { budgetId: event.targetId, ...diff },
      dedupKey: `budget_threshold:${event.id}`,
    });
  }
  return created;
}

type ChannelResult = { ok: boolean; error?: string; at: string };

/** Sends one notification on one channel. */
async function send(
  deps: NotificationDeps,
  channel: string,
  row: {
    organizationId: string;
    type: string;
    title: string;
    body: string;
    data: unknown;
    id: string;
    createdAt: Date;
  },
  preference:
    | { webhookUrl: string | null; webhookSecret: string | null; telegramChatId: string | null }
    | undefined,
): Promise<{ ok: boolean; error?: string }> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const inbox = deps.portalUrl ? `${deps.portalUrl.replace(/\/+$/, '')}/app/notifications` : '';
  const text = [row.title, '', row.body, ...(inbox ? ['', inbox] : [])].join('\n');
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, deps.timeoutMs ?? 10_000);
  const post = async (url: string, body: string, headers: Record<string, string> = {}) => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      signal: controller.signal,
      redirect: 'manual',
    });
    return response.ok ? { ok: true } : { ok: false, error: `HTTP ${String(response.status)}` };
  };
  try {
    if (channel === 'email') {
      if (!deps.mailer?.enabled) return { ok: false, error: 'SMTP is not configured (SMTP_URL)' };
      const owners = await deps.db.membership.findMany({
        where: {
          organizationId: row.organizationId,
          role: 'OWNER',
          user: {
            isActive: true,
            deletedAt: null,
            isServiceAccount: false,
            emailVerifiedAt: { not: null },
          },
        },
        select: { user: { select: { email: true } } },
        take: 20,
      });
      const to = owners.map((m) => m.user.email);
      if (to.length === 0) return { ok: false, error: 'no owner with a verified email address' };
      const sent = await deps.mailer.send({ to, subject: `[DiRouter] ${row.title}`, text });
      return sent.ok ? { ok: true } : { ok: false, error: sent.error };
    }
    if (channel === 'webhook') {
      if (!preference?.webhookUrl) return { ok: false, error: 'webhook URL is not set' };
      const body = JSON.stringify({
        type: 'notification',
        notification: {
          id: row.id,
          type: row.type,
          title: row.title,
          body: row.body,
          data: row.data ?? null,
          createdAt: row.createdAt.toISOString(),
        },
      });
      // A customer-entered URL: https and public addresses only in production, the connection
      // goes to the address that was checked (not to a second DNS answer), and no redirects.
      return await safePost(
        preference.webhookUrl,
        {
          // The notification id is the delivery id: a retry of the same notice carries the same
          // one, so a receiver that already handled it can tell.
          headers: signedWebhookHeaders(
            body,
            preference.webhookSecret,
            row.id,
            (deps.now ?? Date.now)(),
          ),
          body,
          timeoutMs: deps.timeoutMs ?? 10_000,
        },
        { ...deps.urlPolicy, post: deps.postPinned },
      );
    }
    if (channel === 'telegram') {
      if (!deps.telegramBotToken)
        return { ok: false, error: 'Telegram is not configured (NOTIFY_TELEGRAM_BOT_TOKEN)' };
      if (!preference?.telegramChatId) return { ok: false, error: 'Telegram chat is not set' };
      return await post(
        `https://api.telegram.org/bot${deps.telegramBotToken}/sendMessage`,
        JSON.stringify({
          chat_id: preference.telegramChatId,
          text,
          disable_web_page_preview: true,
        }),
      );
    }
    return { ok: false, error: `unsupported channel '${channel}'` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'delivery failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Delivers the channels still pending. A channel that fails stays pending and is tried again on
 * the next run, until `MAX_ATTEMPTS`; the result per channel is kept on the row.
 */
export async function deliverPending(
  deps: NotificationDeps,
  limit = 200,
): Promise<{ delivered: number; failed: number }> {
  const { db } = deps;
  const now = () => new Date((deps.now ?? Date.now)()).toISOString();
  const rows = await db.customerNotification.findMany({
    where: { pendingChannels: { isEmpty: false }, attempts: { lt: MAX_ATTEMPTS } },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
  if (rows.length === 0) return { delivered: 0, failed: 0 };
  const preferences = await db.notificationPreference.findMany({
    where: { organizationId: { in: [...new Set(rows.map((r) => r.organizationId))] } },
  });
  const byOrg = new Map(preferences.map((p) => [p.organizationId, p]));
  let delivered = 0;
  let failed = 0;
  for (const row of rows) {
    const results = { ...((row.deliveries ?? {}) as Record<string, ChannelResult>) };
    const stillPending: string[] = [];
    for (const channel of row.pendingChannels) {
      const result = await send(deps, channel, row, byOrg.get(row.organizationId));
      results[channel] = { ...result, at: now() };
      if (result.ok) delivered++;
      else {
        failed++;
        stillPending.push(channel);
        deps.logger.warn(
          { notification: row.id, channel, error: result.error },
          'customer notification delivery failed',
        );
      }
    }
    await db.customerNotification.update({
      where: { id: row.id },
      data: {
        pendingChannels: stillPending,
        deliveries: results,
        attempts: { increment: 1 },
      },
    });
  }
  return { delivered, failed };
}

/** One run of the `customer-notifications` job: detect, then deliver. */
export async function runCustomerNotifications(deps: NotificationDeps) {
  const created =
    (await scanModelEvents(deps)) + (await scanLowBalance(deps)) + (await scanBudgetEvents(deps));
  return { created, ...(await deliverPending(deps)) };
}
