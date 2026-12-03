/**
 * Status page and SLOs against real Postgres and Valkey (card 36.6): a provider whose health
 * probes start failing shows up as an outage without anyone writing an incident; the operator's
 * incidents reach the page, the RSS feed and the subscribed webhooks; SLO error budgets are
 * computed from the same samples; nothing internal or of another organization is public.
 */
import { createHmac } from 'node:crypto';

import { generateKey, prefixedId } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import {
  MAX_DELIVERY_FAILURES,
  MAX_SUBSCRIPTIONS_PER_HOST,
  StatusPageService,
  SUBSCRIPTIONS_PER_HOUR,
} from './status-page.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PW = 'a-long-enough-password';
const SECRET = 'sk-upstream-secret-value';

interface Status {
  state: string;
  providers: {
    slug: string;
    name: string;
    state: string;
    since: string | null;
    uptimePercent: number | null;
    samples: number;
    daily: { day: string; uptimePercent: number | null }[];
  }[];
  models: { slug: string; provider: string; state: string }[];
  incidents: {
    active: { id: string; title: string; status: string; updates: { message: string }[] }[];
    recent: { id: string; title: string; status: string; resolvedAt: string | null }[];
  };
}

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('status page over HTTP', () => {
  let app: NestFastifyApplication;
  let operator = '';
  let platform = '';
  let alpha = '';
  let beta = '';
  let db: PrismaService['client'];
  let service: StatusPageService;
  const delivered: {
    url: string;
    body: string;
    signature: string | null;
    timestamp?: string | undefined;
    delivery?: string | undefined;
  }[] = [];
  /** URLs whose deliveries fail, as an unreachable or broken receiver would. */
  const broken = new Set<string>();

  const inject = (
    method: string,
    url: string,
    opts: { token?: string; body?: unknown; ip?: string } = {},
  ) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: method as 'GET',
        url: `/api/v1/${url}`,
        remoteAddress: opts.ip ?? '10.36.6.1',
        headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
        ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
      });
  /** The page as a visitor gets it once the 30-second cache has expired. */
  const status = async () => {
    service.clearCache();
    const res = await inject('GET', 'portal/status');
    expect(res.statusCode).toBe(200);
    return res.json<Status>();
  };
  /** Probe results as the worker stores them: one a minute, the newest `startMinutesAgo` ago. */
  const probes = (providerId: string, count: number, ok: boolean, startMinutesAgo = 0) =>
    db.$executeRaw`
      INSERT INTO "provider_health_samples" ("id", "provider_id", "ok", "status", "latency_ms",
        "error_class", "checked_at")
      SELECT gen_random_uuid()::text, ${providerId}, ${ok}, ${ok ? 200 : 503}, ${ok ? 150 : 10000},
             ${ok ? null : 'upstream_unavailable'},
             now() - ((n + ${startMinutesAgo}::int) * interval '1 minute')
      FROM generate_series(0, ${count}::int - 1) AS n`;
  const provider = async (name: string) =>
    (
      await inject('POST', `orgs/${platform}/providers`, {
        token: operator,
        body: {
          name,
          type: 'openai',
          baseUrl: `https://${name.toLowerCase()}.internal.example.test/v1`,
          credentials: [{ name: 'k', secret: SECRET }],
        },
      })
    ).json<{ id: string }>().id;
  const model = (providerId: string, slug: string, isPublic = true) =>
    inject('POST', `orgs/${platform}/models`, {
      token: operator,
      body: {
        providerId,
        upstreamModel: `up-${slug}`,
        slug,
        isPublic,
        pricing: { inputPerMTok: '1', outputPerMTok: '2' },
      },
    });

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
        PUBLIC_PORTAL_URL: 'https://portal.example.test',
      }),
    );
    db = app.get(PrismaService).client;
    service = app.get(StatusPageService);
    service.post = (target, _addresses, init) => {
      const url = target.href;
      delivered.push({
        url,
        body: init.body,
        signature: init.headers['x-dirouter-signature'] ?? null,
        timestamp: init.headers['x-dirouter-timestamp'],
        delivery: init.headers['x-dirouter-delivery'],
      });
      return Promise.resolve({ status: broken.has(url) ? 500 : 200 });
    };
    await db.$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, models, providers, provider_health_samples, provider_slos, status_incidents, status_subscriptions, organizations CASCADE',
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const valkey = app.get(ValkeyService).client;
    const stale = [
      ...(await valkey.keys('portal:public:*')),
      ...(await valkey.keys('portal:status-subscribe:*')),
    ];
    if (stale.length > 0) await valkey.del(...stale);
    operator = (
      await inject('POST', 'auth/setup', {
        body: { organizationName: 'Operator', name: 'O', email: 'st-op@example.com', password: PW },
      })
    ).json<{ accessToken: string }>().accessToken;
    platform =
      (await inject('GET', 'auth/me', { token: operator })).json<{
        organizations: { id: string }[];
      }>().organizations[0]?.id ?? '';
    alpha = await provider('Alpha');
    beta = await provider('Beta');
    const hidden = await provider('Hidden');
    await model(alpha, 'shop/alpha-large');
    await model(alpha, 'shop/alpha-small');
    await model(beta, 'shop/beta');
    await model(hidden, 'shop/internal-only', false);
    // A customer's own provider, failing: none of the public page's business.
    await db.organization.create({
      data: {
        id: 'org_tenant',
        name: 'Tenant',
        slug: 'tenant',
        providers: {
          create: {
            id: 'prv_tenant',
            slug: 'tenant-upstream',
            name: 'Tenant upstream',
            type: 'OPENAI',
            baseUrl: 'https://tenant.internal.example.test',
          },
        },
      },
    });
    await probes('prv_tenant', 30, false);
    await probes(hidden, 30, false);
    // Two healthy hours for both public providers.
    await probes(alpha, 120, true, 10);
    await probes(beta, 120, true);
  });

  afterAll(async () => {
    await service.idle();
    await app.close();
  });

  it('a simulated provider outage shows up on the status page', async () => {
    // Alpha's newest probes are 10 minutes old and all succeeded.
    const before = await status();
    expect(before.state).toBe('operational');
    expect(before.providers.map((p) => [p.slug, p.state])).toEqual([
      ['alpha', 'operational'],
      ['beta', 'operational'],
    ]);
    expect(before.providers[0]).toMatchObject({ uptimePercent: 100, since: null, samples: 120 });

    // The outage: Alpha's last five probes, one a minute, all fail.
    const outageStart = Date.now() - 5 * 60_000;
    await probes(alpha, 5, false);
    const during = await status();
    expect(during.state).toBe('outage');
    const down = during.providers.find((p) => p.slug === 'alpha');
    expect(down).toMatchObject({ name: 'Alpha', state: 'outage', samples: 125, uptimePercent: 96 });
    // "Since" is the first failed probe after the last good one, about four minutes ago.
    expect(Math.abs(Date.parse(down?.since ?? '') - outageStart)).toBeLessThan(90_000);
    expect(down?.daily.at(-1)?.uptimePercent).toBeLessThan(100);
    // Its models are down with it; the other provider and its model are not.
    expect(during.models.map((m) => [m.slug, m.provider, m.state])).toEqual([
      ['shop/alpha-large', 'alpha', 'outage'],
      ['shop/alpha-small', 'alpha', 'outage'],
      ['shop/beta', 'beta', 'operational'],
    ]);
    expect(during.providers.find((p) => p.slug === 'beta')?.state).toBe('operational');
    // No incident was written: the page shows the outage from the probes alone.
    expect(during.incidents.active).toEqual([]);

    // Recovery: the provider answers again and the page follows.
    await db.$executeRaw`
      INSERT INTO "provider_health_samples" ("id", "provider_id", "ok", "status", "latency_ms", "checked_at")
      SELECT gen_random_uuid()::text, ${alpha}, true, 200, 150, now() FROM generate_series(1, 60)`;
    const after = await status();
    expect(after.state).toBe('operational');
    expect(after.providers.find((p) => p.slug === 'alpha')).toMatchObject({
      state: 'operational',
      since: null,
    });
    // The outage stays visible in the history.
    expect(after.providers.find((p) => p.slug === 'alpha')?.uptimePercent).toBeLessThan(100);
  });

  it('is public, cached, and exposes neither internal data nor other organizations', async () => {
    service.clearCache();
    const res = await inject('GET', 'portal/status');
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    for (const internal of [
      alpha,
      beta,
      platform,
      SECRET,
      'internal.example.test',
      'Hidden',
      'internal-only',
      'Tenant',
      'tenant',
      'baseUrl',
      'credential',
    ])
      expect(res.body).not.toContain(internal);
    // The operator endpoints are closed to visitors and to other organizations.
    expect((await inject('GET', `orgs/${platform}/status/incidents`)).statusCode).toBe(401);
    expect(
      (await inject('GET', 'orgs/org_tenant/status/incidents', { token: operator })).statusCode,
    ).toBe(404);
  });

  it('the operator opens, updates and resolves an incident; page, RSS and webhooks follow', async () => {
    const hook = 'http://127.0.0.1:9/status-hook';
    const subscribed = await inject('POST', 'portal/status/subscriptions', { body: { url: hook } });
    expect(subscribed.statusCode).toBe(201);
    const { secret, unsubscribeToken } = subscribed.json<{
      secret: string;
      unsubscribeToken: string;
    }>();
    // The secret is shown once and never stored where the operator list can leak it.
    const listed = await inject('GET', `orgs/${platform}/status/subscriptions`, {
      token: operator,
    });
    expect(listed.json()).toEqual([expect.objectContaining({ url: hook, enabled: true })]);
    expect(listed.body).not.toContain(secret);

    const created = await inject('POST', `orgs/${platform}/status/incidents`, {
      token: operator,
      body: {
        title: 'Elevated errors on Alpha',
        impact: 'major',
        message: 'We are investigating failed requests.',
        providers: ['alpha'],
        models: ['shop/alpha-large'],
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ id: string }>().id;
    await service.idle();

    const open = await status();
    expect(open.state).toBe('outage');
    expect(open.incidents.active).toEqual([
      expect.objectContaining({
        id,
        title: 'Elevated errors on Alpha',
        status: 'investigating',
        updates: [expect.objectContaining({ message: 'We are investigating failed requests.' })],
      }),
    ]);
    // The webhook got the incident as signed JSON.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.url).toBe(hook);
    // The signature covers the time and the delivery id with the body, so a captured request
    // cannot be sent again later or as another delivery.
    const sent = delivered[0];
    expect(sent?.delivery).toMatch(/^dlv_/);
    expect(Math.abs(Number(sent?.timestamp) - Date.now() / 1000)).toBeLessThan(60);
    expect(sent?.signature).toBe(
      `v1=${createHmac('sha256', secret)
        .update(`${sent?.timestamp ?? ''}.${sent?.delivery ?? ''}.${sent?.body ?? ''}`)
        .digest('hex')}`,
    );
    expect(JSON.parse(delivered[0]?.body ?? '{}')).toMatchObject({
      type: 'incident.created',
      incident: { id, status: 'investigating', impact: 'major', providers: ['alpha'] },
    });

    const updated = await inject('POST', `orgs/${platform}/status/incidents/${id}/updates`, {
      token: operator,
      body: { status: 'resolved', message: 'A fix is in place & <confirmed>.' },
    });
    expect(updated.statusCode).toBe(201);
    await service.idle();
    const closed = await status();
    expect(closed.state).toBe('operational');
    expect(closed.incidents.active).toEqual([]);
    expect(closed.incidents.recent[0]).toMatchObject({ id, status: 'resolved' });
    expect(closed.incidents.recent[0]?.resolvedAt).not.toBeNull();
    expect(JSON.parse(delivered[1]?.body ?? '{}')).toMatchObject({
      type: 'incident.updated',
      incident: { id, status: 'resolved' },
    });

    const rss = await inject('GET', 'portal/status/rss');
    expect(rss.headers['content-type']).toContain('application/rss+xml');
    expect(rss.body).toContain('<title>[resolved] Elevated errors on Alpha</title>');
    expect(rss.body).toContain('A fix is in place &amp; &lt;confirmed&gt;.');
    expect(rss.body).toContain('<link>https://portal.example.test/status</link>');

    // The incident is in the audit log under the operator's name.
    const audit = await db.auditLog.findMany({
      where: { organizationId: platform, action: { startsWith: 'status_incident.' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual([
      'status_incident.created',
      'status_incident.updated',
    ]);

    // Unsubscribing with the token stops deliveries.
    expect(
      (await inject('POST', 'portal/status/unsubscribe', { body: { token: unsubscribeToken } }))
        .statusCode,
    ).toBe(204);
    expect(
      (await inject('POST', 'portal/status/unsubscribe', { body: { token: unsubscribeToken } }))
        .statusCode,
    ).toBe(404);
  });

  it('one webhook URL has one spelling, and a host gets a few subscriptions at most', async () => {
    const subscribe = (url: string, ip: string) =>
      inject('POST', 'portal/status/subscriptions', { body: { url }, ip });
    const first = await subscribe(
      'HTTP://Hooks.Example.TEST:80/Path?Key=Value#section',
      '10.36.6.60',
    );
    expect(first.statusCode, first.body).toBe(201);
    // Stored and answered in the canonical form: host in lower case, no default port, no
    // fragment; path and query untouched.
    expect(first.json<{ url: string }>().url).toBe('http://hooks.example.test/Path?Key=Value');
    for (const same of [
      'http://hooks.example.test/Path?Key=Value',
      'http://HOOKS.example.test./Path?Key=Value#other',
      'http://hooks.example.test:80/Path?Key=Value',
    ])
      expect((await subscribe(same, '10.36.6.61')).statusCode, same).toBe(409);
    // Another path or port is another webhook of the same host, up to the cap per host.
    expect(
      (await subscribe('http://hooks.example.test/path?Key=Value', '10.36.6.61')).statusCode,
    ).toBe(201);
    expect((await subscribe('http://hooks.example.test:8080/third', '10.36.6.61')).statusCode).toBe(
      201,
    );
    expect(MAX_SUBSCRIPTIONS_PER_HOST).toBe(3);
    const fourth = await subscribe('https://HOOKS.example.test/fourth', '10.36.6.62');
    expect(fourth.statusCode).toBe(409);
    expect(fourth.json<{ detail: string }>().detail).toContain('host');
    // A host that only starts with the same letters is another host.
    expect(
      (await subscribe('http://hooks.example.test.other.test/x', '10.36.6.62')).statusCode,
    ).toBe(201);
    await db.statusSubscription.deleteMany({ where: { url: { contains: 'hooks.example.test' } } });
  });

  it('webhook subscriptions are validated, rate limited and disabled when they keep failing', async () => {
    const subscribe = (url: string, ip: string) =>
      inject('POST', 'portal/status/subscriptions', { body: { url }, ip });
    expect((await subscribe('ftp://example.test/hook', '10.36.6.50')).statusCode).toBe(400);
    expect((await subscribe('http://user:pw@example.test/hook', '10.36.6.50')).statusCode).toBe(
      400,
    );
    const failing = 'http://127.0.0.1:9/broken';
    expect((await subscribe(failing, '10.36.6.51')).statusCode).toBe(201);
    expect((await subscribe(failing, '10.36.6.52')).statusCode).toBe(409);
    for (let i = 1; i < SUBSCRIPTIONS_PER_HOUR; i++)
      expect(
        (await subscribe(`http://h${String(i)}.hooks.example.test/h`, '10.36.6.51')).statusCode,
      ).toBe(201);
    // The limit is counted before the host is looked up: a refused request costs no DNS query.
    const lookups: string[] = [];
    const realCheck = service.outboundCheck;
    service.outboundCheck = (url, options) => {
      lookups.push(String(url));
      return realCheck(url, options);
    };
    expect((await subscribe('http://late.hooks.example.test/h', '10.36.6.51')).statusCode).toBe(
      429,
    );
    expect(lookups).toEqual([]);
    expect((await subscribe('http://first.hooks.example.test/h', '10.36.6.53')).statusCode).toBe(
      201,
    );
    expect(lookups).toEqual(['http://first.hooks.example.test/h']);
    service.outboundCheck = realCheck;
    await db.statusSubscription.deleteMany({ where: { url: { contains: 'first.hooks' } } });

    // One more failure after nine disables the webhook; the healthy ones keep receiving.
    broken.add(failing);
    await db.statusSubscription.update({
      where: { url: failing },
      data: { failures: MAX_DELIVERY_FAILURES - 1 },
    });
    delivered.length = 0;
    const res = await inject('POST', `orgs/${platform}/status/incidents`, {
      token: operator,
      body: { title: 'Planned maintenance', impact: 'maintenance', message: 'Tonight.' },
    });
    await service.idle();
    expect(delivered).toHaveLength(SUBSCRIPTIONS_PER_HOUR);
    expect(await db.statusSubscription.findUnique({ where: { url: failing } })).toMatchObject({
      enabled: false,
      failures: MAX_DELIVERY_FAILURES,
      lastError: 'HTTP 500',
    });
    expect(
      await db.statusSubscription.findUnique({ where: { url: 'http://h1.hooks.example.test/h' } }),
    ).toMatchObject({ enabled: true, failures: 0 });
    expect((await status()).state).toBe('maintenance');
    delivered.length = 0;
    await inject('DELETE', `orgs/${platform}/status/incidents/${res.json<{ id: string }>().id}`, {
      token: operator,
    });
    expect((await status()).incidents.active).toEqual([]);
    // Deleting an incident is not announced, and the disabled webhook gets nothing more.
    await service.idle();
    expect(delivered).toEqual([]);
  });

  it('an SLO reports its error budget from the health samples, per organization', async () => {
    const totals = await db.providerHealthSample.groupBy({
      by: ['ok'],
      where: { providerId: alpha },
      _count: true,
    });
    const failures = totals.find((t) => !t.ok)?._count ?? 0;
    const samples = totals.reduce((sum, t) => sum + t._count, 0);
    expect(failures).toBe(5);

    const created = await inject('POST', `orgs/${platform}/slos`, {
      token: operator,
      body: { name: 'Alpha availability', providerId: alpha, targetPercent: 90, windowDays: 30 },
    });
    expect(created.statusCode).toBe(201);
    const allowed = Math.round(samples * 0.1 * 100) / 100;
    expect(created.json()).toMatchObject({
      name: 'Alpha availability',
      providerName: 'Alpha',
      targetPercent: 90,
      windowDays: 30,
      budget: {
        failures: 5,
        allowedFailures: allowed,
        remainingPercent: Math.round(((allowed - 5) / allowed) * 10_000) / 100,
        status: 'ok',
      },
    });
    const id = created.json<{ id: string }>().id;

    // A stricter objective is already missed by the simulated outage.
    const strict = await inject('PATCH', `orgs/${platform}/slos/${id}`, {
      token: operator,
      body: { targetPercent: 99.9 },
    });
    expect(
      strict.json<{ budget: { status: string; remainingPercent: number } }>().budget,
    ).toMatchObject({
      status: 'exhausted',
    });
    expect(
      strict.json<{ budget: { remainingPercent: number } }>().budget.remainingPercent,
    ).toBeLessThan(0);

    // Without a provider the SLO covers every provider of the organization (Hidden failed 30).
    const all = await inject('POST', `orgs/${platform}/slos`, {
      token: operator,
      body: { name: 'Everything', targetPercent: 99 },
    });
    expect(all.json<{ budget: { failures: number } }>().budget.failures).toBe(35);

    // Another organization's provider cannot be named, and its SLOs are its own.
    expect(
      (
        await inject('POST', `orgs/${platform}/slos`, {
          token: operator,
          body: { name: 'Not mine', providerId: 'prv_tenant', targetPercent: 99 },
        })
      ).statusCode,
    ).toBe(404);
    await db.providerSlo.create({
      data: {
        id: prefixedId('slo'),
        organizationId: 'org_tenant',
        name: 'Tenant SLO',
        targetPercent: 99,
      },
    });
    const mine = (await inject('GET', `orgs/${platform}/slos`, { token: operator })).json<
      { name: string }[]
    >();
    expect(mine.map((s) => s.name)).toEqual(['Alpha availability', 'Everything']);
    expect((await inject('GET', 'orgs/org_tenant/slos', { token: operator })).statusCode).toBe(404);
    expect(
      (await inject('DELETE', `orgs/${platform}/slos/${id}`, { token: operator })).statusCode,
    ).toBe(204);
    expect(
      (
        await inject('POST', `orgs/${platform}/slos`, {
          token: operator,
          body: { name: 'Bad', targetPercent: 101 },
        })
      ).statusCode,
    ).toBe(422);
  });
});
