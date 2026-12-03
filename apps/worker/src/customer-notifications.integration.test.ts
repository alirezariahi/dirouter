/**
 * Customer notifications on real Postgres (card 36.2): a model's price change is told to exactly
 * the customers who used that model, on the channels each chose; new and retiring models, low
 * balance and budget thresholds; nothing is sent twice. Email, webhook and Telegram are captured
 * in-process, nothing reaches the network.
 * Runs with INTEGRATION_DATABASE_URL and INTEGRATION_VALKEY_URL set.
 */
import { createPrismaClient, ensureSystemWallets } from '@dirouter/db';
import { createLogger, prefixedId } from '@dirouter/shared';
import type { Mailer, MailMessage } from '@dirouter/shared/mail';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHmac } from 'node:crypto';

import {
  deliverPending,
  MAX_ATTEMPTS,
  type NotificationDeps,
  runCustomerNotifications,
  scanBudgetEvents,
  scanLowBalance,
  scanModelEvents,
} from './customer-notifications.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const logger = createLogger({ service: 'test', level: 'silent' });

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('customer notifications on real Postgres', () => {
  const db = createPrismaClient({ databaseUrl: DATABASE_URL ?? '', maxConnections: 4 });
  const mails: MailMessage[] = [];
  const posts: {
    url: string;
    body: string;
    signature: string | null;
    timestamp?: string | undefined;
    delivery?: string | undefined;
  }[] = [];
  /** Hosts that answer 500, as a broken receiver would. */
  const broken = new Set<string>();
  const mailer: Mailer = {
    enabled: true,
    send: (message) => {
      mails.push(message);
      return Promise.resolve({ ok: true, messageId: 'm' });
    },
    close: () => undefined,
  };
  const deps: NotificationDeps = {
    db,
    logger,
    mailer,
    telegramBotToken: 'bot-token',
    portalUrl: 'https://portal.example.test',
    fetchImpl: (input, init) => {
      const url = input as string;
      posts.push({
        url,
        body: init?.body as string,
        signature: new Headers(init?.headers).get('x-dirouter-signature'),
      });
      return Promise.resolve(
        new Response('', { status: broken.has(new URL(url).host) ? 500 : 200 }),
      );
    },
    postPinned: (url, _addresses, init) => {
      posts.push({
        url: url.href,
        body: init.body,
        signature: init.headers['x-dirouter-signature'] ?? null,
        timestamp: init.headers['x-dirouter-timestamp'],
        delivery: init.headers['x-dirouter-delivery'],
      });
      return Promise.resolve({ status: broken.has(url.host) ? 500 : 200 });
    },
  };
  const PLATFORM = 'org_ntf_platform';
  const PROVIDER = 'prv_ntf';
  const inbox = async (organizationId: string, type?: string) =>
    (
      await db.customerNotification.findMany({
        where: { organizationId, ...(type ? { type } : {}) },
        orderBy: { createdAt: 'asc' },
      })
    ).map((n) => ({ type: n.type, title: n.title, body: n.body, pending: n.pendingChannels }));
  const notified = async (type: string) =>
    (await db.customerNotification.findMany({ where: { type }, select: { organizationId: true } }))
      .map((n) => n.organizationId)
      .sort();
  const customer = async (
    id: string,
    preference?: {
      events?: object;
      webhookUrl?: string;
      webhookSecret?: string;
      telegramChatId?: string;
      lowBalanceUsd?: string;
    },
  ) => {
    await db.organization.create({
      data: {
        id,
        name: id,
        slug: id.replace(/_/g, '-'),
        prepaid: true,
        memberships: {
          create: {
            id: prefixedId('mem'),
            role: 'OWNER',
            user: {
              create: {
                id: `usr_${id}`,
                email: `${id}@example.test`,
                name: id,
                passwordHash: 'x',
              },
            },
          },
        },
        ...(preference ? { notificationPreference: { create: preference } } : {}),
      },
    });
  };
  /** A day of usage of a model by an organization, as the rollup writes it. */
  const used = (organizationId: string, modelSlug: string, daysAgo = 1) =>
    db.$executeRaw`
      INSERT INTO "usage_daily" ("bucket", "organization_id", "project_id", "api_key_id",
        "model_slug", "provider_id", "requests")
      VALUES (current_date - ${daysAgo}::int, ${organizationId}, 'prj', 'key', ${modelSlug},
              ${PROVIDER}, 10)`;
  const model = (id: string, slug: string, input: string, isPublic = true) =>
    db.model.create({
      data: {
        id,
        organizationId: PLATFORM,
        providerId: PROVIDER,
        slug,
        upstreamModel: slug,
        inputPrice: input,
        outputPrice: '8',
        saleMultiplier: '1.5',
        isPublic,
      },
    });

  beforeAll(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE customer_notifications, notification_preferences, model_notice_states, audit_logs, memberships, users, models, providers, usage_daily, wallet_entries, wallet_transactions, wallets, organizations CASCADE',
    );
    // The truncation reaches the system wallets the migration seeded; put them back for the
    // suites that run after this one.
    await ensureSystemWallets(db);
    await db.organization.create({
      data: {
        id: PLATFORM,
        name: 'Operator',
        slug: 'ntf-operator',
        isPlatform: true,
        providers: {
          create: {
            id: PROVIDER,
            slug: 'up',
            name: 'Up',
            type: 'OPENAI',
            baseUrl: 'https://up.example.test',
          },
        },
      },
    });
    await model('mdl_alpha', 'shop/alpha', '2');
    await model('mdl_beta', 'shop/beta', '4');
    await model('mdl_hidden', 'shop/hidden', '1', false);

    // Ann: used alpha, wants email, webhook and Telegram for price changes.
    await customer('org_ann', {
      events: { price_change: { enabled: true, channels: ['email', 'webhook', 'telegram'] } },
      webhookUrl: 'http://hooks.ann.example.test/dirouter',
      webhookSecret: 'ann-secret',
      telegramChatId: '4242',
    });
    // Bob: used alpha, never opened the settings (inbox only).
    await customer('org_bob');
    // Cy: used beta only.
    await customer('org_cy', {
      events: { price_change: { enabled: true, channels: ['email'] } },
    });
    // Di: used alpha but turned price changes off.
    await customer('org_di', { events: { price_change: { enabled: false, channels: [] } } });
    // Ed: used alpha too long ago to count.
    await customer('org_ed');
    // Flo: never used anything.
    await customer('org_flo');
    await used('org_ann', 'shop/alpha');
    await used('org_ann', 'shop/alpha', 5);
    await used('org_bob', 'shop/alpha', 30);
    await used('org_cy', 'shop/beta');
    await used('org_di', 'shop/alpha');
    await used('org_ed', 'shop/alpha', 120);
    // The operator's own tests of the model do not make it a customer.
    await used(PLATFORM, 'shop/alpha');
  });

  afterAll(async () => {
    // This wallet's balance was set without ledger entries; it must not stay behind for the
    // ledger checks of other suites.
    await db.wallet.deleteMany({ where: { id: 'wal_cy' } });
    await db.$disconnect();
  });

  it('the first run records the existing models and announces nothing', async () => {
    expect(await runCustomerNotifications(deps)).toEqual({ created: 0, delivered: 0, failed: 0 });
    expect(await db.customerNotification.count()).toBe(0);
    expect(
      (await db.modelNoticeState.findMany({ orderBy: { slug: 'asc' } })).map((s) => [
        s.slug,
        s.prices,
      ]),
    ).toEqual([
      ['shop/alpha', { inputPerMTok: '3.00000000', outputPerMTok: '12.00000000' }],
      ['shop/beta', { inputPerMTok: '6.00000000', outputPerMTok: '12.00000000' }],
    ]);
  });

  it('a price change of a model notifies exactly the customers who used that model', async () => {
    await db.model.update({ where: { id: 'mdl_alpha' }, data: { inputPrice: '4' } });
    expect(await scanModelEvents(deps)).toBe(2);
    // Ann and Bob used alpha. Not Cy (another model), Di (opted out), Ed (too long ago), Flo
    // (never), nor the operator.
    expect(await notified('price_change')).toEqual(['org_ann', 'org_bob']);
    expect(await inbox('org_bob')).toEqual([
      {
        type: 'price_change',
        title: 'Price change: shop/alpha',
        body: 'The price of shop/alpha has changed.\ninput per million tokens: $3 → $6',
        pending: [],
      },
    ]);
    expect((await inbox('org_ann'))[0]?.pending).toEqual(['email', 'webhook', 'telegram']);

    // Running again, as every minute does, tells nobody twice.
    expect(await scanModelEvents(deps)).toBe(0);
    expect(await db.customerNotification.count()).toBe(2);

    // A change of the other model reaches its own users only.
    await db.model.update({ where: { id: 'mdl_beta' }, data: { saleMultiplier: '2' } });
    expect(await scanModelEvents(deps)).toBe(1);
    expect(await notified('price_change')).toEqual(['org_ann', 'org_bob', 'org_cy']);
    expect((await inbox('org_cy'))[0]?.body).toBe(
      'The price of shop/beta has changed.\ninput per million tokens: $6 → $8\noutput per million tokens: $12 → $16',
    );
    // A private model's price is nobody's business.
    await db.model.update({ where: { id: 'mdl_hidden' }, data: { inputPrice: '9' } });
    expect(await scanModelEvents(deps)).toBe(0);
  });

  it('delivers on the channels each customer chose: email to the owner, signed webhook, Telegram', async () => {
    expect(await deliverPending(deps)).toEqual({ delivered: 4, failed: 0 });
    // Email: Ann and Cy asked for it; it goes to the organization owner's verified address.
    expect(mails.map((m) => [m.to, m.subject])).toEqual([
      [['org_ann@example.test'], '[DiRouter] Price change: shop/alpha'],
      [['org_cy@example.test'], '[DiRouter] Price change: shop/beta'],
    ]);
    expect(mails[0]?.text).toContain('input per million tokens: $3 → $6');
    expect(mails[0]?.text).toContain('https://portal.example.test/app/notifications');
    const webhook = posts.find((p) => p.url === 'http://hooks.ann.example.test/dirouter');
    expect(JSON.parse(webhook?.body ?? '{}')).toMatchObject({
      type: 'notification',
      notification: {
        type: 'price_change',
        title: 'Price change: shop/alpha',
        data: { model: 'shop/alpha', after: { inputPerMTok: '6.00000000' } },
      },
    });
    // Signed over the time, the delivery id and the body, so a capture cannot be replayed later
    // or passed off as another delivery. The delivery id is the notification's id.
    const notice = await db.customerNotification.findFirstOrThrow({
      where: { organizationId: 'org_ann', type: 'price_change' },
    });
    expect(webhook?.delivery).toBe(notice.id);
    expect(Math.abs(Number(webhook?.timestamp) - Date.now() / 1000)).toBeLessThan(60);
    expect(webhook?.signature).toBe(
      `v1=${createHmac('sha256', 'ann-secret')
        .update(`${webhook?.timestamp ?? ''}.${notice.id}.${webhook?.body ?? ''}`)
        .digest('hex')}`,
    );
    const telegram = posts.find((p) => p.url.startsWith('https://api.telegram.org/'));
    expect(telegram?.url).toBe('https://api.telegram.org/botbot-token/sendMessage');
    expect(JSON.parse(telegram?.body ?? '{}')).toMatchObject({ chat_id: '4242' });
    expect(posts).toHaveLength(2);
    // Nothing is pending any more, so another run sends nothing.
    expect(await deliverPending(deps)).toEqual({ delivered: 0, failed: 0 });
    expect(mails).toHaveLength(2);
  });

  it('a failed channel is retried on later runs and gives up after the limit; the inbox keeps the notice', async () => {
    broken.add('hooks.ann.example.test');
    await db.model.update({ where: { id: 'mdl_alpha' }, data: { inputPrice: '5' } });
    await scanModelEvents(deps);
    posts.length = 0;
    expect(await deliverPending(deps)).toEqual({ delivered: 2, failed: 1 });
    const pending = async () =>
      (
        await db.customerNotification.findFirstOrThrow({
          where: { organizationId: 'org_ann', pendingChannels: { isEmpty: false } },
        })
      ).pendingChannels;
    expect(await pending()).toEqual(['webhook']);
    // Only the failed channel is tried again: no second email or Telegram message.
    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++)
      expect(await deliverPending(deps)).toEqual({ delivered: 0, failed: 1 });
    expect(await deliverPending(deps)).toEqual({ delivered: 0, failed: 0 });
    expect(posts.filter((p) => p.url.includes('hooks.ann'))).toHaveLength(MAX_ATTEMPTS);
    // Every retry of one notice carries the same delivery id.
    expect(
      new Set(posts.filter((p) => p.url.includes('hooks.ann')).map((p) => p.delivery)).size,
    ).toBe(1);
    expect(posts.filter((p) => p.url.includes('telegram'))).toHaveLength(1);
    const row = await db.customerNotification.findFirstOrThrow({
      where: { organizationId: 'org_ann', attempts: MAX_ATTEMPTS },
    });
    expect(row.deliveries).toMatchObject({
      email: { ok: true },
      telegram: { ok: true },
      webhook: { ok: false, error: 'HTTP 500' },
    });
    broken.clear();
  });

  it('a new public model is announced to every customer, a retirement date to the model’s users', async () => {
    await model('mdl_gamma', 'shop/gamma', '1');
    expect(await scanModelEvents(deps)).toBe(6);
    expect(await notified('new_model')).toEqual([
      'org_ann',
      'org_bob',
      'org_cy',
      'org_di',
      'org_ed',
      'org_flo',
    ]);
    expect((await inbox('org_flo', 'new_model'))[0]).toMatchObject({
      title: 'New model: shop/gamma',
      body: 'shop/gamma is now available.\ninput per million tokens: $1.5\noutput per million tokens: $12',
    });

    await db.model.update({
      where: { id: 'mdl_alpha' },
      data: { deprecationDate: new Date('2027-03-01') },
    });
    expect(await scanModelEvents(deps)).toBe(3);
    // Di turned off price changes, not retirements.
    expect(await notified('deprecation')).toEqual(['org_ann', 'org_bob', 'org_di']);
    expect((await inbox('org_di', 'deprecation'))[0]?.body).toContain('retired on 2027-03-01');
    expect(await scanModelEvents(deps)).toBe(0);
  });

  it('low balance is told once per dip below the customer’s threshold', async () => {
    await db.notificationPreference.update({
      where: { organizationId: 'org_cy' },
      data: { lowBalanceUsd: '5' },
    });
    const wallet = (balanceUsd: string) =>
      db.wallet.upsert({
        where: { organizationId: 'org_cy' },
        create: { id: 'wal_cy', kind: 'CUSTOMER', organizationId: 'org_cy', balanceUsd },
        update: { balanceUsd },
      });
    await wallet('20');
    expect(await scanLowBalance(deps)).toBe(0);
    await wallet('4.5');
    expect(await scanLowBalance(deps)).toBe(1);
    expect((await inbox('org_cy', 'low_balance'))[0]).toMatchObject({
      title: 'Low balance',
      body: 'Your balance is $4.5, at or below your threshold of $5. Top up to keep your requests going.',
    });
    // Still low a minute later, and lower still: no second notice.
    await wallet('1');
    expect(await scanLowBalance(deps)).toBe(0);
    // Topped up, then low again: a new dip, a new notice.
    await wallet('50');
    expect(await scanLowBalance(deps)).toBe(0);
    await wallet('2');
    expect(await scanLowBalance({ ...deps, now: () => Date.now() + 1000 })).toBe(1);
    expect(await notified('low_balance')).toEqual(['org_cy', 'org_cy']);
  });

  it('a budget threshold the gateway reported becomes a notification of that customer', async () => {
    await db.auditLog.create({
      data: {
        id: 'aud_budget_1',
        organizationId: 'org_bob',
        action: 'budget.threshold_crossed',
        targetType: 'budget',
        targetId: 'bud_1',
        diff: {
          threshold: 80,
          kind: 'usd',
          spent: '8.1',
          limit: '10',
          scope: 'organization',
          period: 'monthly',
        },
      },
    });
    expect(await scanBudgetEvents(deps)).toBe(1);
    expect(await scanBudgetEvents(deps)).toBe(0);
    expect((await inbox('org_bob', 'budget_threshold'))[0]).toMatchObject({
      title: 'Budget at 80% of its limit',
      body: 'A monthly budget (organization) reached 80%: $8.1 of $10 spent.',
    });
    expect(await notified('budget_threshold')).toEqual(['org_bob']);
  });

  it('a webhook is sent to the address that was checked, not to what the name resolves to next', async () => {
    await customer('org_pin', { webhookUrl: 'https://rebind.example.test/hook' });
    const pending = (id: string) =>
      db.customerNotification.create({
        data: {
          id,
          organizationId: 'org_pin',
          type: 'new_model',
          title: 'New model',
          body: 'b',
          dedupKey: id,
          pendingChannels: ['webhook'],
        },
      });
    // A rebinding name: a public address when it is checked, loopback for whoever asks again.
    let lookups = 0;
    const requests: { url: string; addresses: unknown }[] = [];
    const production: NotificationDeps = {
      ...deps,
      urlPolicy: {
        production: true,
        lookup: () =>
          Promise.resolve([{ address: lookups++ === 0 ? '93.184.216.34' : '127.0.0.1' }]),
      },
      postPinned: (url, addresses) => {
        requests.push({ url: url.href, addresses });
        return Promise.resolve({ status: 200 });
      },
    };
    await pending('ntf_pin_1');
    expect(await deliverPending(production)).toEqual({ delivered: 1, failed: 0 });
    expect(lookups).toBe(1);
    expect(requests).toEqual([
      {
        url: 'https://rebind.example.test/hook',
        addresses: [{ address: '93.184.216.34', family: 4 }],
      },
    ]);
    // By the next delivery the name points inward: it is refused and nothing is sent.
    await pending('ntf_pin_2');
    expect(await deliverPending(production)).toEqual({ delivered: 0, failed: 1 });
    expect(requests).toHaveLength(1);
    expect(
      (await db.customerNotification.findUniqueOrThrow({ where: { id: 'ntf_pin_2' } })).deliveries,
    ).toMatchObject({
      webhook: { ok: false, error: 'url host resolves to a private or reserved address' },
    });
    await db.customerNotification.deleteMany({ where: { organizationId: 'org_pin' } });
  });
});
