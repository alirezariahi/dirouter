/**
 * Sprint 7 guardrail API over HTTP: service and webhook secrets (cards 39.1 and 39.2), the SSRF
 * check of their addresses, tool stages (39.3), the platform baseline that a tenant can only make
 * stricter, monitor mode and hit statistics (39.4), and judge and topic policies (39.5).
 */
import { decrypt, generateKey, parseKeyring } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TokenService } from '../auth/crypto.js';
import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';
import { assertGuardrailUrls } from './guardrails.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const MASTER_KEY = generateKey();
const A = 'org_guard_a';

/** A resolver that answers like DNS would for these names, without the network. */
const lookup = (host: string) =>
  Promise.resolve(
    host === 'hooks.example.com'
      ? [{ address: '93.184.216.34' }]
      : host === 'internal.corp'
        ? [{ address: '10.1.2.3' }]
        : [{ address: '127.0.0.1' }],
  );

describe('guardrail addresses: SSRF (card 39.2)', () => {
  const hook = (url: string) => ({ url });
  it('refuses an internal address in production', async () => {
    for (const url of [
      'https://127.0.0.1/check',
      'https://10.0.0.5/check',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/check',
      'https://internal.corp/check',
    ])
      await expect(
        assertGuardrailUrls('webhook', hook(url), { production: true, lookup }),
        url,
      ).rejects.toThrow(/private or reserved/);
    await expect(
      assertGuardrailUrls('webhook', hook('http://hooks.example.com/check'), {
        production: true,
        lookup,
      }),
    ).rejects.toThrow(/https/);
    await expect(
      assertGuardrailUrls(
        'external',
        { provider: 'presidio', endpoint: 'https://internal.corp' },
        { production: true, lookup },
      ),
    ).rejects.toThrow(/private or reserved/);
  });

  it('accepts a public address in production and anything in development', async () => {
    await expect(
      assertGuardrailUrls('webhook', hook('https://hooks.example.com/check'), {
        production: true,
        lookup,
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertGuardrailUrls('webhook', hook('http://127.0.0.1:9000/check'), { production: false }),
    ).resolves.toBeUndefined();
  });
});

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('guardrails over HTTP (sprint 7)', () => {
  let app: NestFastifyApplication;
  let operator = '';
  let platform = '';
  let tenant = '';

  const call = (method: string, url: string, t: string, body?: unknown) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: method as 'GET',
        url: `/api/v1/${url}`,
        headers: { authorization: `Bearer ${t}` },
        ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
      });
  const op = (method: string, path: string, body?: unknown) =>
    call(method, `orgs/${platform}/guardrails${path}`, operator, body);
  const as = (method: string, path: string, body?: unknown) =>
    call(method, `orgs/${A}/guardrails${path}`, tenant, body);
  const db = () => app.get(PrismaService).client;
  const snapshot = async () => (await app.get(SnapshotService).build()).guardrails ?? [];

  beforeAll(async () => {
    app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        VALKEY_URL,
        MASTER_KEY,
        KEY_PEPPER: 'q'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
      }),
    );
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, guardrail_baseline_overrides, guardrail_policies, organizations CASCADE',
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    operator = (
      await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          payload: {
            organizationName: 'Operator',
            name: 'O',
            email: 'guard-op@example.com',
            password: 'a-long-enough-password',
          },
        })
    ).json<{ accessToken: string }>().accessToken;
    platform =
      (await call('GET', 'auth/me', operator)).json<{ organizations: { id: string }[] }>()
        .organizations[0]?.id ?? '';
    const user = await db().user.create({
      data: { id: `usr_${A}`, email: `${A}@example.com`, name: A, passwordHash: 'x' },
    });
    await db().organization.create({
      data: {
        id: A,
        name: A,
        slug: 'guard-a',
        memberships: { create: { id: `mem_${A}`, userId: user.id, role: 'OWNER' } },
        projects: { create: { id: `prj_${A}`, name: 'P', slug: 'p' } },
      },
    });
    tenant = await new TokenService('j'.repeat(32)).signAccess({ sub: user.id, email: user.email });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  describe('secrets of services and webhooks (cards 39.1 and 39.2)', () => {
    it('a webhook gets a signing secret shown once, stored encrypted, never listed', async () => {
      const res = await as('POST', '', {
        name: 'Customer check',
        type: 'webhook',
        stage: 'all',
        config: { url: 'https://hooks.example.com/check', timeoutMs: 800, failMode: 'closed' },
      });
      expect(res.statusCode).toBe(201);
      const created = res.json<{ id: string; secret: string; hasSecret: boolean }>();
      expect(created.secret).toMatch(/^whsec_/);
      expect(created.hasSecret).toBe(true);
      const list = (await as('GET', '')).body;
      expect(list).not.toContain(created.secret);
      expect(list).not.toContain('secretEnc');
      const stored = (await snapshot()).find((g) => g.id === created.id);
      expect(stored?.stage).toBe('all');
      expect(
        decrypt(parseKeyring(MASTER_KEY), stored?.secret ?? '', `guardrail:${created.id}`),
      ).toBe(created.secret);
    });

    it('an external service keeps its credential write-only; a webhook cannot lose its secret', async () => {
      const res = await as('POST', '', {
        name: 'Lakera',
        type: 'external',
        stage: 'request',
        config: { provider: 'lakera', costPerCallUsd: 0.001 },
        secret: 'lakera-api-key-123',
      });
      expect(res.statusCode).toBe(201);
      expect(res.body).not.toContain('lakera-api-key-123');
      const hook = (await as('GET', ''))
        .json<{ id: string; type: string }[]>()
        .find((g) => g.type === 'webhook');
      expect((await as('PATCH', `/${hook?.id ?? ''}`, { secret: '' })).statusCode).toBe(400);
    });

    it('a policy that becomes a webhook gets a signing secret, shown once', async () => {
      const created = await as('POST', '', {
        name: 'Becomes a webhook',
        type: 'keyword',
        config: { terms: ['x'] },
      });
      const id = created.json<{ id: string; hasSecret: boolean }>().id;
      const patched = await as('PATCH', `/${id}`, {
        type: 'webhook',
        config: { url: 'https://hooks.example.com/check' },
      });
      expect(patched.statusCode).toBe(200);
      const body = patched.json<{ secret?: string; hasSecret: boolean }>();
      expect(body.secret).toMatch(/^whsec_/);
      expect(body.hasSecret).toBe(true);
      const stored = (await snapshot()).find((g) => g.id === id);
      expect(decrypt(parseKeyring(MASTER_KEY), stored?.secret ?? '', `guardrail:${id}`)).toBe(
        body.secret,
      );
      // A later change keeps it and shows nothing.
      const again = await as('PATCH', `/${id}`, { name: 'Still a webhook' });
      expect(again.json<{ secret?: string }>().secret).toBeUndefined();
      await as('DELETE', `/${id}`);
    });

    it('a config import checks the addresses of services and webhooks as a save does', async () => {
      await app.get(SnapshotService).rebuild('test: before export');
      const exported = await call('GET', `orgs/${A}/config/export.yaml`, tenant);
      expect(exported.statusCode).toBe(200);
      const doc = JSON.parse(exported.json<{ yaml: string }>().yaml) as {
        guardrails: { type: string; config: Record<string, unknown> }[];
      };
      const hook = doc.guardrails.find((g) => g.type === 'webhook');
      expect(hook).toBeDefined();
      if (hook) hook.config = { ...hook.config, url: 'https://user:pw@hooks.example.com/check' };
      const imported = await call('POST', `orgs/${A}/config/import.yaml`, tenant, {
        yaml: JSON.stringify(doc),
      });
      expect(imported.statusCode).toBe(400);
      expect(imported.body).toMatch(/credentials/);
    });

    it('validates the configuration of the new types', async () => {
      const bad = [
        { type: 'external', config: { provider: 'acme' } },
        { type: 'external', config: { provider: 'bedrock', region: 'us-east-1' } },
        { type: 'webhook', config: {} },
        { type: 'webhook', config: { url: 'ftp://hooks.example.com' } },
        { type: 'judge', config: { model: 'small' } },
        { type: 'topic', config: { model: 'small' } },
        { type: 'topic', config: { model: 'small', allowed: ['x'], sampleRate: 3 } },
      ];
      for (const body of bad)
        expect(
          (await as('POST', '', { name: 'x', ...body })).statusCode,
          JSON.stringify(body),
        ).toBe(400);
    });
  });

  describe('tool stages, judge and topic (cards 39.3 and 39.5)', () => {
    it('stores tool-stage, judge and topic policies as the gateway reads them', async () => {
      const tool = await as('POST', '', {
        name: 'Secrets in tool arguments',
        type: 'secret',
        stage: 'tool_call',
        action: 'redact',
      });
      const topic = await as('POST', '', {
        name: 'Only our product',
        type: 'topic',
        stage: 'request',
        config: {
          model: 'small',
          allowed: ['DiRouter, our AI gateway', 'دی‌روتر، درگاه هوش مصنوعی ما'],
          sampleRate: 0.5,
        },
      });
      const judge = await as('POST', '', {
        name: 'No promises',
        type: 'judge',
        stage: 'response',
        config: { model: 'small', instruction: 'Flag any promise of a refund.' },
      });
      expect([tool.statusCode, topic.statusCode, judge.statusCode]).toEqual([201, 201, 201]);
      const ids = [tool, topic, judge].map((r) => r.json<{ id: string }>().id);
      const stored = (await snapshot()).filter((g) => ids.includes(g.id));
      expect(stored.map((g) => [g.type, g.stage])).toEqual(
        expect.arrayContaining([
          ['secret', 'tool_call'],
          ['topic', 'request'],
          ['judge', 'response'],
        ]),
      );
    });
  });

  describe('platform baseline and monitor mode (card 39.4)', () => {
    let baselineId = '';

    it('only the platform organization creates a baseline', async () => {
      const denied = await as('POST', '', { name: 'x', type: 'secret', baseline: true });
      expect(denied.statusCode).toBe(403);
      const res = await op('POST', '', {
        name: 'No credentials anywhere',
        type: 'secret',
        stage: 'all',
        action: 'redact',
        mode: 'monitor',
        baseline: true,
      });
      expect(res.statusCode).toBe(201);
      baselineId = res.json<{ id: string }>().id;
      const stored = (await snapshot()).find((g) => g.id === baselineId && g.baseline);
      expect(stored).toMatchObject({ baseline: true, mode: 'monitor', action: 'redact' });
    });

    it('a tenant sees the baseline read-only and cannot disable, edit or delete it', async () => {
      const listed = (await as('GET', '')).json<{ id: string; readOnly?: boolean }[]>();
      expect(listed.find((g) => g.id === baselineId)?.readOnly).toBe(true);
      for (const patch of [
        { enabled: false },
        { action: 'flag' },
        { mode: 'monitor' },
        { stage: 'response' },
      ]) {
        const res = await as('PATCH', `/${baselineId}`, patch);
        expect(res.statusCode, JSON.stringify(patch)).toBe(403);
        expect(res.body).toMatch(/platform baseline/);
      }
      expect((await as('DELETE', `/${baselineId}`)).statusCode).toBe(403);
      const row = await db().guardrailPolicy.findUnique({ where: { id: baselineId } });
      expect(row).toMatchObject({ enabled: true, action: 'redact', mode: 'monitor' });
    });

    it('a tenant cannot weaken the baseline, only make it stricter', async () => {
      // The baseline redacts: flag is weaker.
      const weaker = await as('POST', `/${baselineId}/tighten`, { action: 'flag' });
      expect(weaker.statusCode).toBe(403);
      expect(weaker.body).toMatch(/only be made stricter/);
      // There is no way to ask for monitoring: the body is refused as invalid.
      expect((await as('POST', `/${baselineId}/tighten`, { mode: 'monitor' })).statusCode).toBe(
        422,
      );
      const stricter = await as('POST', `/${baselineId}/tighten`, {
        action: 'block',
        mode: 'enforce',
      });
      expect(stricter.statusCode).toBe(200);
      const copy = (await snapshot()).find((g) => g.baselineOf === baselineId);
      expect(copy).toMatchObject({ organizationId: A, action: 'block' });
      expect(copy?.mode).toBeUndefined();
    });

    it('a later stronger baseline is never weakened by an older override', async () => {
      await as('POST', `/${baselineId}/tighten`, { action: 'redact' });
      await op('PATCH', `/${baselineId}`, { action: 'block' });
      expect((await snapshot()).find((g) => g.baselineOf === baselineId)?.action).toBe('block');
      // Removing the override returns to the baseline, never below it.
      expect((await as('DELETE', `/${baselineId}/tighten`)).statusCode).toBe(204);
      expect((await snapshot()).some((g) => g.baselineOf === baselineId)).toBe(false);
    });

    it('a config rollback never brings back a stricter copy weaker than the baseline is now', async () => {
      const snapshots = app.get(SnapshotService);
      const created = await op('POST', '', {
        name: 'Rollback baseline',
        type: 'regex',
        stage: 'request',
        action: 'flag',
        config: { pattern: 'old-[0-9]+' },
        baseline: true,
      });
      const id = created.json<{ id: string }>().id;
      expect((await as('POST', `/${id}/tighten`, { action: 'redact' })).statusCode).toBe(200);
      const old = await snapshots.rebuild('test: copy at redact');
      // The operator makes the baseline block, on another pattern.
      await op('PATCH', `/${id}`, { action: 'block', config: { pattern: 'new-[0-9]+' } });
      await snapshots.rebuild('test: baseline at block');
      const rolled = await call(
        'POST',
        `orgs/${A}/config/versions/${String(old)}/rollback`,
        tenant,
        {
          reason: 'test',
        },
      );
      expect(rolled.statusCode).toBe(200);
      const published = await snapshots.latest();
      const guardrails = (published?.snapshot as { guardrails: Record<string, unknown>[] })
        .guardrails;
      const copy = guardrails.find((g) => g.baselineOf === id && g.organizationId === A);
      expect(copy).toMatchObject({ action: 'block', config: { pattern: 'new-[0-9]+' } });
      await as('DELETE', `/${id}/tighten`);
      await op('DELETE', `/${id}`);
    });

    it('stores monitor mode for a tenant policy', async () => {
      const res = await as('POST', '', {
        name: 'Watch injections',
        type: 'prompt_injection',
        mode: 'monitor',
      });
      const id = res.json<{ id: string }>().id;
      expect((await snapshot()).find((g) => g.id === id)?.mode).toBe('monitor');
    });

    it('reports hit statistics per policy, stage and day; baseline totals for the operator', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const valkey = app.get(ValkeyService).client;
      await valkey.del(`guardrail:stats:${today}:org:${A}`, `guardrail:stats:${today}:baseline`);
      await valkey.hset(`guardrail:stats:${today}:org:${A}`, {
        [`${baselineId}|request|hits`]: '3',
        [`${baselineId}|request|monitored`]: '3',
        [`${baselineId}|tool_call|hits`]: '1',
        [`${baselineId}|tool_call|monitored`]: '1',
        'grd_gone|request|calls': '2',
        'grd_gone|request|costMicros': '3000',
      });
      await valkey.hset(`guardrail:stats:${today}:baseline`, {
        [`${baselineId}|request|hits`]: '9',
      });
      const res = await as('GET', '/stats?days=7');
      expect(res.statusCode).toBe(200);
      const stats = res.json<{
        policies: {
          policyId: string;
          baseline?: boolean;
          totals: Record<string, number>;
          stages: Record<string, Record<string, number>>;
          costUsd: number;
          deleted?: boolean;
        }[];
        daily: { date: string; hits: number }[];
      }>();
      const base = stats.policies.find((p) => p.policyId === baselineId);
      expect(base).toMatchObject({ baseline: true, totals: { hits: 4, monitored: 4 } });
      expect(base?.stages.tool_call?.hits).toBe(1);
      expect(stats.policies.find((p) => p.policyId === 'grd_gone')).toMatchObject({
        deleted: true,
        costUsd: 0.003,
      });
      expect(stats.daily).toHaveLength(7);
      expect(stats.daily.at(-1)).toMatchObject({ date: today, hits: 4 });
      expect((await as('GET', '/stats?scope=baseline')).statusCode).toBe(403);
      const baseline = await op('GET', '/stats?scope=baseline&days=1');
      expect(
        baseline.json<{ policies: { totals: { hits: number } }[] }>().policies[0]?.totals.hits,
      ).toBe(9);
    });
  });

  describe('a change and its audit row commit together', () => {
    const failAudit = async (action: string) => {
      await db().$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION grd_fail_audit() RETURNS trigger AS $$
        BEGIN
          IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit write refused'; END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await db().$executeRawUnsafe(
        'CREATE TRIGGER grd_fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION grd_fail_audit()',
      );
    };
    const restoreAudit = async () => {
      await db().$executeRawUnsafe('DROP TRIGGER IF EXISTS grd_fail_audit ON audit_logs');
      await db().$executeRawUnsafe('DROP FUNCTION IF EXISTS grd_fail_audit()');
    };

    it('a refused audit row leaves no guardrail behind', async () => {
      await failAudit('guardrail.created');
      try {
        const res = await as('POST', '', { name: 'never saved', type: 'secret' });
        expect(res.statusCode).toBe(500);
      } finally {
        await restoreAudit();
      }
      expect(
        await db().guardrailPolicy.count({ where: { organizationId: A, name: 'never saved' } }),
      ).toBe(0);
    });

    it('a refused audit row keeps the guardrail as it was', async () => {
      const created = await as('POST', '', { name: 'kept', type: 'secret' });
      expect(created.statusCode).toBe(201);
      const id = created.json<{ id: string }>().id;
      await failAudit('guardrail.deleted');
      try {
        expect((await as('DELETE', `/${id}`)).statusCode).toBe(500);
      } finally {
        await restoreAudit();
      }
      expect(await db().guardrailPolicy.count({ where: { id } })).toBe(1);
      expect((await as('DELETE', `/${id}`)).statusCode).toBe(204);
    });
  });
});
