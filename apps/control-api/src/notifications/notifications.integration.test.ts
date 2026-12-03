/**
 * Notification settings, the portal inbox and announcements against real Postgres and Valkey
 * (card 36.2). The worker writes inbox rows (see apps/worker customer-notifications tests); here
 * they are inserted as it would write them.
 */
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import { NotificationsService } from './notifications.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PW = 'a-long-enough-password';

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('customer notifications over HTTP', () => {
  let app: NestFastifyApplication;
  let operator = '';
  let platform = '';
  let db: PrismaService['client'];

  const inject = (method: string, url: string, opts: { token?: string; body?: unknown } = {}) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: method as 'GET',
        url: `/api/v1/${url}`,
        remoteAddress: '10.36.2.1',
        headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
        ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
      });
  const put = (body: unknown) =>
    inject('PUT', `orgs/${platform}/notifications/preferences`, { token: operator, body });

  beforeAll(async () => {
    app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        VALKEY_URL,
        MASTER_KEY: generateKey(),
        KEY_PEPPER: 'q'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
        NOTIFY_TELEGRAM_BOT_TOKEN: 'bot-token',
      }),
    );
    db = app.get(PrismaService).client;
    await db.$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, models, providers, customer_notifications, notification_preferences, announcements, organizations CASCADE',
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const valkey = app.get(ValkeyService).client;
    const stale = await valkey.keys('portal:public:*');
    if (stale.length > 0) await valkey.del(...stale);
    operator = (
      await inject('POST', 'auth/setup', {
        body: { organizationName: 'Operator', name: 'O', email: 'nt-op@example.com', password: PW },
      })
    ).json<{ accessToken: string }>().accessToken;
    platform =
      (await inject('GET', 'auth/me', { token: operator })).json<{
        organizations: { id: string }[];
      }>().organizations[0]?.id ?? '';
    await db.organization.create({ data: { id: 'org_other', name: 'Other', slug: 'nt-other' } });
  });

  afterAll(async () => {
    await app.close();
  });

  it('without settings every event is on and goes to the inbox only', async () => {
    const res = await inject('GET', `orgs/${platform}/notifications/preferences`, {
      token: operator,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      events: {
        low_balance: { enabled: true, channels: [] },
        price_change: { enabled: true, channels: [] },
        deprecation: { enabled: true, channels: [] },
        new_model: { enabled: true, channels: [] },
        budget_threshold: { enabled: true, channels: [] },
      },
      webhookUrl: null,
      hasWebhookSecret: false,
      telegramChatId: null,
      lowBalanceUsd: null,
      // No SMTP in this test; the Telegram bot is configured.
      available: { email: false, webhook: true, telegram: true },
    });
  });

  it('stores channels per event, keeps the webhook secret to itself and refuses unusable channels', async () => {
    // A channel needs its address.
    expect(
      (await put({ events: { price_change: { enabled: true, channels: ['webhook'] } } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await put({ events: { new_model: { enabled: true, channels: ['telegram'] } } })).statusCode,
    ).toBe(400);
    expect((await put({ webhookUrl: 'ftp://example.test/x' })).statusCode).toBe(400);
    expect((await put({ telegramChatId: 'not a chat' })).statusCode).toBe(422);
    // A public channel name proves nothing about who owns the channel; only a numeric id is kept.
    const named = await put({ telegramChatId: '@somebody_elses_channel' });
    expect(named.statusCode).toBe(422);
    expect(named.body).toContain('numeric chat id');
    expect(
      (await db.notificationPreference.findMany({ where: { telegramChatId: { startsWith: '@' } } }))
        .length,
    ).toBe(0);
    expect((await put({ lowBalanceUsd: '-1' })).statusCode).toBe(422);

    const saved = await put({
      events: {
        price_change: { enabled: true, channels: ['email', 'webhook', 'telegram'] },
        new_model: { enabled: false, channels: [] },
      },
      webhookUrl: 'https://hooks.example.test/dirouter',
      webhookSecret: 'top-secret-value',
      telegramChatId: '-1001234567890',
      lowBalanceUsd: '5',
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      events: {
        price_change: { enabled: true, channels: ['email', 'webhook', 'telegram'] },
        new_model: { enabled: false, channels: [] },
        low_balance: { enabled: true, channels: [] },
      },
      webhookUrl: 'https://hooks.example.test/dirouter',
      hasWebhookSecret: true,
      telegramChatId: '-1001234567890',
      lowBalanceUsd: '5.00000000',
    });
    expect(saved.body).not.toContain('top-secret-value');

    // A partial update keeps the rest, and the placeholder keeps the stored secret.
    const partial = await put({
      events: { deprecation: { enabled: true, channels: ['email'] } },
      webhookSecret: '***',
    });
    expect(partial.json()).toMatchObject({
      events: {
        price_change: { channels: ['email', 'webhook', 'telegram'] },
        deprecation: { channels: ['email'] },
      },
      hasWebhookSecret: true,
    });
    expect(
      (await db.notificationPreference.findUniqueOrThrow({ where: { organizationId: platform } }))
        .webhookSecret,
    ).toBe('top-secret-value');
    // Removing the URL while a channel still uses it is refused; with the channel gone it works
    // and takes the secret with it.
    expect((await put({ webhookUrl: null })).statusCode).toBe(400);
    const cleared = await put({
      events: { price_change: { enabled: true, channels: ['email'] } },
      webhookUrl: null,
    });
    expect(cleared.json()).toMatchObject({ webhookUrl: null, hasWebhookSecret: false });
    // The audit trail names the fields, never the values.
    const audit = await db.auditLog.findMany({
      where: { action: 'notification_preferences.updated' },
    });
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain('top-secret-value');
  });

  it('the inbox lists an organization’s own notifications, newest first, and marks them read', async () => {
    const row = (id: string, organizationId: string, minutesAgo: number) => ({
      id,
      organizationId,
      type: 'price_change',
      title: `Price change ${id}`,
      body: 'input per million tokens: $3 → $6',
      dedupKey: id,
      createdAt: new Date(Date.now() - minutesAgo * 60_000),
      pendingChannels: ['email'],
    });
    await db.customerNotification.createMany({
      data: [
        row('ntf_old', platform, 30),
        row('ntf_new', platform, 1),
        row('ntf_theirs', 'org_other', 2),
      ],
    });
    const list = () =>
      inject('GET', `orgs/${platform}/notifications`, { token: operator }).then((res) =>
        res.json<{ unread: number; items: { id: string; readAt: string | null }[] }>(),
      );
    const first = await list();
    expect(first.unread).toBe(2);
    expect(first.items.map((n) => n.id)).toEqual(['ntf_new', 'ntf_old']);
    // Delivery bookkeeping is not part of the inbox.
    expect(JSON.stringify(first)).not.toContain('pendingChannels');

    expect(
      (await inject('POST', `orgs/${platform}/notifications/ntf_new/read`, { token: operator }))
        .statusCode,
    ).toBe(200);
    // Another organization's notification cannot be touched or read.
    expect(
      (await inject('POST', `orgs/${platform}/notifications/ntf_theirs/read`, { token: operator }))
        .statusCode,
    ).toBe(404);
    expect(
      (await inject('GET', 'orgs/org_other/notifications', { token: operator })).statusCode,
    ).toBe(404);
    expect((await inject('GET', `orgs/${platform}/notifications`)).statusCode).toBe(401);
    const unreadOnly = (
      await inject('GET', `orgs/${platform}/notifications?unread=true`, { token: operator })
    ).json<{ unread: number; items: { id: string }[] }>();
    expect(unreadOnly).toMatchObject({ unread: 1, items: [{ id: 'ntf_old' }] });

    const all = await inject('POST', `orgs/${platform}/notifications/read-all`, {
      token: operator,
    });
    expect(all.json()).toEqual({ read: 1 });
    expect((await list()).unread).toBe(0);
    expect(
      (await db.customerNotification.findUniqueOrThrow({ where: { id: 'ntf_theirs' } })).readAt,
    ).toBeNull();
  });

  it('the operator’s announcement is a public banner between its two dates', async () => {
    const service = app.get(NotificationsService);
    const banner = async () => {
      service.clearCache();
      const res = await inject('GET', 'portal/announcements');
      expect(res.statusCode).toBe(200);
      return res.json<{ id: string; title: string; severity: string }[]>();
    };
    expect(await banner()).toEqual([]);
    const create = (body: unknown) =>
      inject('POST', `orgs/${platform}/announcements`, { token: operator, body });
    const now = Date.now();
    const live = await create({
      title: 'Maintenance on Friday',
      body: 'Requests may be slower between 02:00 and 03:00 UTC.',
      severity: 'warning',
    });
    expect(live.statusCode).toBe(201);
    await create({ title: 'Not yet', startsAt: new Date(now + 3_600_000).toISOString() });
    await create({
      title: 'Already over',
      startsAt: new Date(now - 7_200_000).toISOString(),
      endsAt: new Date(now - 3_600_000).toISOString(),
    });
    expect(
      (
        await create({
          title: 'Backwards',
          startsAt: new Date(now).toISOString(),
          endsAt: new Date(now - 1000).toISOString(),
        })
      ).statusCode,
    ).toBe(400);

    const shown = await banner();
    expect(shown).toEqual([
      expect.objectContaining({ title: 'Maintenance on Friday', severity: 'warning' }),
    ]);
    // The public answer does not say who wrote it.
    expect(JSON.stringify(shown)).not.toContain('createdById');
    expect((await inject('GET', 'portal/announcements')).headers['cache-control']).toBe(
      'public, max-age=30',
    );

    // Only the platform organization's members manage announcements.
    expect((await inject('GET', `orgs/${platform}/announcements`)).statusCode).toBe(401);
    expect(
      (await inject('GET', 'orgs/org_other/announcements', { token: operator })).statusCode,
    ).toBe(404);
    expect(
      (await inject('GET', `orgs/${platform}/announcements`, { token: operator })).json<
        unknown[]
      >(),
    ).toHaveLength(3);

    const id = live.json<{ id: string }>().id;
    const ended = await inject('PATCH', `orgs/${platform}/announcements/${id}`, {
      token: operator,
      body: { endsAt: new Date(Date.now() + 500).toISOString() },
    });
    expect(ended.statusCode).toBe(200);
    expect(
      (await inject('DELETE', `orgs/${platform}/announcements/${id}`, { token: operator }))
        .statusCode,
    ).toBe(204);
    expect(await banner()).toEqual([]);
  });
});
