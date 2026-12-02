/**
 * The provisioning API over HTTP (card 36.3): a customer's management key creates an API key with
 * a budget, changes and revokes it, reads the balance and usage, and reaches nothing outside its
 * own organization or its own scopes.
 * Runs only with INTEGRATION_DATABASE_URL and INTEGRATION_VALKEY_URL.
 */
import { ensureSystemWallets, ensureWallet, postTransaction, SYSTEM_WALLETS } from '@dirouter/db';
import { generateKey, hashApiKey, prefixedId } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import { MAX_MANAGEMENT_KEYS, PROVISIONING_SCOPES } from './provisioning.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PW = 'a-long-enough-password';
const PEPPER = 'p'.repeat(32);

interface ManagementKey {
  id: string;
  name: string;
  prefix: string;
  key: string;
  scopes: string[];
  expiresAt: string | null;
}
interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  key?: string;
  state: string;
  projectId: string;
  rpm: number | null;
  allowedModels: string[];
  budgets: { period: string; limitUsd: string | null }[];
}
interface Problem {
  code: string;
  detail: string;
}

// The last test fills the organization up to its cap of management keys, one request each.
describe.skipIf(!DATABASE_URL || !VALKEY_URL)(
  'provisioning API (card 36.3)',
  { timeout: 60_000 },
  () => {
    let app: NestFastifyApplication;
    let owner = '';
    let org = '';
    let defaultProject = '';
    let otherOrg = '';
    let otherKey = '';

    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      url: string,
      bearer: string,
      body?: unknown,
      ip = '10.0.0.1',
    ) =>
      app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method,
          url: `/api/v1/${url}`,
          remoteAddress: ip,
          headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
    const db = () => app.get(PrismaService).client;
    const managementKey = async (name: string, extra: Record<string, unknown> = {}) => {
      const res = await call('POST', `orgs/${org}/management-keys`, owner, { name, ...extra });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<ManagementKey>();
    };

    beforeAll(async () => {
      app = await createApp(
        envSchema.parse({
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          DATABASE_URL,
          VALKEY_URL,
          MASTER_KEY: generateKey(),
          KEY_PEPPER: PEPPER,
          JWT_SECRET: 'j'.repeat(32),
          INTERNAL_TOKEN: 'i'.repeat(32),
        }),
      );
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      await db().$executeRawUnsafe(
        'TRUNCATE refresh_tokens, invitations, memberships, audit_logs, budgets, api_keys, projects, teams, management_tokens, service_accounts, users, wallet_transactions, wallets, organizations CASCADE',
      );
      const stale = await app.get(ValkeyService).client.keys('dirouter:login:*');
      if (stale.length > 0) await app.get(ValkeyService).client.del(...stale);
      owner = (
        await call('POST', 'auth/setup', '', {
          organizationName: 'Customer',
          name: 'Owner',
          email: 'owner@provisioning.test',
          password: PW,
        })
      ).json<{ accessToken: string }>().accessToken;
      org = (await db().organization.findFirstOrThrow()).id;
      const projects = (await call('GET', `orgs/${org}/projects`, owner)).json<
        { id: string; slug: string }[]
      >();
      defaultProject =
        projects.find((p) => p.slug === 'default')?.id ??
        (await call('POST', `orgs/${org}/projects`, owner, { name: 'Default' })).json<{
          id: string;
        }>().id;

      // Another customer with a key of its own, which nothing below may see or touch.
      otherOrg = prefixedId('org');
      otherKey = prefixedId('key');
      const otherProject = prefixedId('prj');
      await db().organization.create({
        data: {
          id: otherOrg,
          name: 'Other customer',
          slug: 'other-provisioning',
          projects: { create: { id: otherProject, name: 'Default', slug: 'default' } },
        },
      });
      await db().apiKey.create({
        data: {
          id: otherKey,
          organizationId: otherOrg,
          projectId: otherProject,
          name: 'theirs',
          prefix: 'dr-otherorg',
          hash: hashApiKey('dr-otherorg-secret', PEPPER),
        },
      });
    });

    afterAll(async () => {
      await app.close();
    });

    it('a person creates a management key; its secret is shown once and stored only as a hash', async () => {
      const created = await managementKey('backend', { expiresInDays: 30 });
      expect(created.key).toMatch(/^drm_[A-Za-z0-9_-]{43}$/);
      expect(created.prefix).toBe(created.key.slice(0, 12));
      expect([...created.scopes].sort()).toEqual([...PROVISIONING_SCOPES].sort());
      expect(Date.parse(created.expiresAt ?? '')).toBeGreaterThan(Date.now() + 29 * 86_400_000);

      const listed = (await call('GET', `orgs/${org}/management-keys`, owner)).json<
        Record<string, unknown>[]
      >();
      expect(listed).toEqual([expect.objectContaining({ id: created.id, name: 'backend' })]);
      expect(JSON.stringify(listed)).not.toContain(created.key);
      const row = await db().managementToken.findUniqueOrThrow({ where: { id: created.id } });
      expect(row.kind).toBe('provisioning');
      expect(JSON.stringify(row)).not.toContain(created.key);
      // Without a session nothing is listed or created.
      expect((await call('GET', `orgs/${org}/management-keys`, '')).statusCode).toBe(401);
      expect(
        (await call('POST', `orgs/${org}/management-keys`, owner, { name: '' })).statusCode,
      ).toBe(422);
    });

    it('a management key creates a key with a budget, changes it and revokes it', async () => {
      const mk = (await managementKey('lifecycle')).key;

      const created = await call('POST', 'provisioning/keys', mk, {
        name: 'user-1001',
        rpm: 60,
        allowedModels: ['shop/fast'],
        budgets: [{ period: 'monthly', limitUsd: '25' }],
      });
      expect(created.statusCode, created.body).toBe(201);
      const key = created.json<ApiKey>();
      // An API key for the gateway, not another management key; in the default project.
      expect(key.key).toMatch(/^dr-[a-z0-9]{8}-[a-z0-9]{40}$/);
      expect(key).toMatchObject({
        name: 'user-1001',
        state: 'active',
        projectId: defaultProject,
        rpm: 60,
        allowedModels: ['shop/fast'],
        budgets: [expect.objectContaining({ period: 'monthly', limitUsd: '25' })],
      });
      const budget = await db().budget.findFirstOrThrow({
        where: { scope: 'API_KEY', scopeId: key.id },
      });
      expect(budget.limitUsd?.toFixed(2)).toBe('25.00');
      expect(budget.organizationId).toBe(org);

      // Listed and readable without the secret.
      const list = (await call('GET', 'provisioning/keys', mk)).json<ApiKey[]>();
      expect(list.map((k) => k.id)).toContain(key.id);
      expect(JSON.stringify(list)).not.toContain(key.key ?? 'never');
      const one = await call('GET', `provisioning/keys/${key.id}`, mk);
      expect(one.json<ApiKey>()).toMatchObject({ id: key.id, name: 'user-1001' });
      expect(one.json<ApiKey>().key).toBeUndefined();

      // The limit and the budget change.
      const patched = await call('PATCH', `provisioning/keys/${key.id}`, mk, {
        rpm: 120,
        budgets: [{ period: 'monthly', limitUsd: '40' }],
      });
      expect(patched.statusCode, patched.body).toBe(200);
      expect(patched.json<ApiKey>()).toMatchObject({
        rpm: 120,
        budgets: [expect.objectContaining({ limitUsd: '40' })],
      });
      expect((await call('PATCH', `provisioning/keys/${key.id}`, mk, { rpm: -1 })).statusCode).toBe(
        422,
      );

      // Revoked: the row the gateway's snapshot is built from says so, and the list drops it.
      const revoked = await call('DELETE', `provisioning/keys/${key.id}`, mk);
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json<ApiKey>().state).toBe('revoked');
      const stored = await db().apiKey.findUniqueOrThrow({ where: { id: key.id } });
      expect(stored.status).toBe('REVOKED');
      expect(stored.revokedAt).toBeInstanceOf(Date);
      const after = (await call('GET', 'provisioning/keys', mk)).json<ApiKey[]>();
      expect(after.map((k) => k.id)).not.toContain(key.id);
      const all = (await call('GET', 'provisioning/keys?includeInactive=true', mk)).json<
        ApiKey[]
      >();
      expect(all.find((k) => k.id === key.id)?.state).toBe('revoked');

      // Every step is in the audit log, with the management key's service account as the actor.
      const audit = await db().auditLog.findMany({
        where: { organizationId: org, targetId: key.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(audit.map((a) => a.action)).toEqual(['key.created', 'key.updated', 'key.revoked']);
      const account = await db().serviceAccount.findFirstOrThrow({ where: { name: 'lifecycle' } });
      expect(new Set(audit.map((a) => a.actorUserId))).toEqual(new Set([account.userId]));
    });

    it('a management key reads the balance and the usage of its organization', async () => {
      const mk = (await managementKey('reader')).key;
      const empty = await call('GET', 'provisioning/balance', mk);
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toMatchObject({ currency: 'USD', balanceUsd: '0.00000000' });

      // The setup above emptied the wallet tables, the system accounts included.
      await ensureSystemWallets(db());
      const wallet = await ensureWallet(db(), org);
      await postTransaction(db(), {
        kind: 'gift',
        idempotencyKey: `provisioning-test:${org}`,
        description: 'Test credit',
        legs: [
          { walletId: wallet.id, amountUsd: '12.5' },
          { walletId: SYSTEM_WALLETS.promo, amountUsd: '-12.5' },
        ],
      });
      expect((await call('GET', 'provisioning/balance', mk)).json()).toEqual({
        currency: 'USD',
        prepaid: expect.any(Boolean) as boolean,
        balanceUsd: '12.50000000',
        heldUsd: expect.stringMatching(/^0(\.0+)?$/) as string,
        availableUsd: expect.stringMatching(/^12\.50*$/) as string,
      });

      const usage = await call('GET', 'provisioning/usage?from=2026-11-01&to=2026-11-08', mk);
      expect(usage.statusCode, usage.body).toBe(200);
      expect(usage.json()).toMatchObject({
        from: '2026-11-01',
        to: '2026-11-08',
        totals: { requests: 0 },
        byKey: [],
      });
      expect(usage.json<{ byDay: unknown[] }>().byDay).toHaveLength(7);
      expect((await call('GET', 'provisioning/usage?from=nonsense', mk)).statusCode).toBe(422);
    });

    it('a management key cannot reach another organization', async () => {
      const mk = (await managementKey('isolated')).key;
      // The other customer's key is not listed, readable, changeable or revocable.
      const list = (await call('GET', 'provisioning/keys?includeInactive=true', mk)).json<
        ApiKey[]
      >();
      expect(list.map((k) => k.id)).not.toContain(otherKey);
      expect((await call('GET', `provisioning/keys/${otherKey}`, mk)).statusCode).toBe(404);
      expect(
        (await call('PATCH', `provisioning/keys/${otherKey}`, mk, { name: 'mine now' })).statusCode,
      ).toBe(404);
      expect((await call('DELETE', `provisioning/keys/${otherKey}`, mk)).statusCode).toBe(404);
      const untouched = await db().apiKey.findUniqueOrThrow({ where: { id: otherKey } });
      expect(untouched).toMatchObject({ name: 'theirs', status: 'ACTIVE' });
      // Nor can a key be put into the other customer's project.
      const otherProject = await db().project.findFirstOrThrow({
        where: { organizationId: otherOrg },
      });
      const planted = await call('POST', 'provisioning/keys', mk, {
        name: 'planted',
        projectId: otherProject.id,
      });
      expect(planted.statusCode).toBe(404);
      expect(await db().apiKey.count({ where: { organizationId: otherOrg } })).toBe(1);
      // The organization routes of the other customer look as if they did not exist.
      for (const path of ['keys', 'wallet', 'usage', 'members', 'management-keys'])
        expect((await call('GET', `orgs/${otherOrg}/${path}`, mk)).statusCode, path).toBe(404);
    });

    it('a management key has only its own scopes and cannot manage management keys', async () => {
      const mk = (await managementKey('narrow')).key;
      // Its scopes work on the organization routes as well.
      expect((await call('GET', `orgs/${org}/keys`, mk)).statusCode).toBe(200);
      // Outside them: members, organization settings, audit log.
      for (const path of ['members', 'audit'])
        expect((await call('GET', `orgs/${org}/${path}`, mk)).statusCode, path).toBe(403);
      expect(
        (
          await call('POST', `orgs/${org}/invitations`, mk, {
            email: 'x@example.com',
            role: 'ADMIN',
          })
        ).statusCode,
      ).toBe(403);
      // It cannot list, mint or revoke management keys, nor service accounts and their tokens.
      expect((await call('GET', `orgs/${org}/management-keys`, mk)).statusCode).toBe(403);
      expect(
        (await call('POST', `orgs/${org}/management-keys`, mk, { name: 'child' })).statusCode,
      ).toBe(403);
      expect(
        (await call('POST', `orgs/${org}/service-accounts`, mk, { name: 'x', role: 'ADMIN' }))
          .statusCode,
      ).toBe(403);
      // A key it creates cannot carry privileges an owner must grant.
      const admin = await call('POST', 'provisioning/keys', mk, { name: 'adm', mcpAdmin: 'write' });
      expect(admin.statusCode).toBe(403);
      const passthrough = await call('POST', 'provisioning/keys', mk, {
        name: 'raw',
        passthroughProviders: ['*'],
      });
      expect(passthrough.statusCode).toBe(403);
    });

    it('the provisioning API accepts only a working management key', async () => {
      expect((await call('GET', 'provisioning/keys', '')).statusCode).toBe(401);
      // A person's session and an API key are not management keys.
      const session = await call('GET', 'provisioning/keys', owner);
      expect(session.statusCode).toBe(401);
      expect(session.json<Problem>().detail).toContain('management key');
      expect((await call('GET', 'provisioning/keys', 'dr-otherorg-secret')).statusCode).toBe(401);
      expect((await call('GET', 'provisioning/keys', `drm_${'x'.repeat(43)}`)).statusCode).toBe(
        401,
      );

      // An address allowlist is enforced.
      const pinned = await managementKey('pinned', { allowedIps: ['10.0.0.0/24'] });
      expect(
        (await call('GET', 'provisioning/balance', pinned.key, undefined, '10.0.0.9')).statusCode,
      ).toBe(200);
      expect(
        (await call('GET', 'provisioning/balance', pinned.key, undefined, '192.0.2.1')).statusCode,
      ).toBe(403);
      // An expired key is refused.
      await db().managementToken.update({
        where: { id: pinned.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect((await call('GET', 'provisioning/balance', pinned.key)).statusCode).toBe(401);

      // Revocation works at once and removes the key's service account.
      const short = await managementKey('short-lived');
      expect((await call('GET', 'provisioning/keys', short.key)).statusCode).toBe(200);
      expect(
        (await call('DELETE', `orgs/${org}/management-keys/${short.id}`, owner)).statusCode,
      ).toBe(204);
      expect((await call('GET', 'provisioning/keys', short.key)).statusCode).toBe(401);
      expect(
        (await call('POST', 'provisioning/keys', short.key, { name: 'late' })).statusCode,
      ).toBe(401);
      const account = await db().serviceAccount.findFirstOrThrow({
        where: { name: 'short-lived' },
      });
      expect(account.deletedAt).toBeInstanceOf(Date);
      const listed = (await call('GET', `orgs/${org}/management-keys`, owner)).json<
        { id: string }[]
      >();
      expect(listed.map((k) => k.id)).not.toContain(short.id);
      // Revoking twice, or a key of another kind or organization, changes nothing.
      expect(
        (await call('DELETE', `orgs/${org}/management-keys/${short.id}`, owner)).statusCode,
      ).toBe(204);
      expect(
        (await call('DELETE', `orgs/${org}/management-keys/mtk_unknown`, owner)).statusCode,
      ).toBe(404);
    });

    it('an organization has a bounded number of management keys', async () => {
      const active = await db().managementToken.count({
        where: { organizationId: org, kind: 'provisioning', revokedAt: null },
      });
      for (let i = active; i < MAX_MANAGEMENT_KEYS; i++) await managementKey(`fill-${String(i)}`);
      const over = await call('POST', `orgs/${org}/management-keys`, owner, {
        name: 'one too many',
      });
      expect(over.statusCode).toBe(409);
      expect(await db().serviceAccount.count({ where: { name: 'one too many' } })).toBe(0);
    });
  },
);
