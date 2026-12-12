/**
 * SSO domain verification against real Postgres and Valkey, over HTTP, with an in-process OIDC
 * provider and a fake DNS resolver: a domain listed in a connection signs nobody in until its
 * organization proves it controls it, and one organization only can.
 */
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { DnsTxtResolver } from './sso-domains.js';
import { SSO_STATE_COOKIE } from './sso.controller.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const PW = 'a-long-enough-password';

interface DomainView {
  domain: string;
  txtName: string;
  txtValue: string;
  verified: boolean;
}

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('SSO domain verification', () => {
  let app: NestFastifyApplication;
  const idp = Fastify();
  let idpUrl = '';
  const codes = new Map<string, string>();
  let nextIdentity: Record<string, unknown> = {};
  /** TXT records the fake resolver answers with, by record name. */
  const txt = new Map<string, string[][]>();
  const tokens: Record<string, string> = {};

  const db = () => app.get(PrismaService).client;
  const http = (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    opts: { token?: string | undefined; body?: unknown; cookie?: string } = {},
  ) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method,
        url: `/api/v1/${url}`,
        remoteAddress: '10.21.0.1',
        headers: {
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
        },
        ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
      });
  const domains = async (org: string, token: string | undefined) =>
    (await http('GET', `orgs/${org}/sso/domains`, { token })).json<DomainView[]>();
  const lookup = async (email: string) => {
    const res = await http('POST', 'auth/sso/lookup', { body: { email } });
    expect(res.statusCode).toBe(200);
    return res.body === '' ? null : res.json<{ connectionId: string } | null>();
  };
  /** A whole OIDC sign-in through a connection, as the dashboard drives it. */
  const signIn = async (connectionId: string, email: string) => {
    const started = await http('POST', `auth/sso/${connectionId}/start`, { body: {} });
    expect(started.statusCode, started.body).toBe(200);
    const url = new URL(started.json<{ authorizationUrl: string }>().authorizationUrl);
    const binding = started.cookies.find((c) => c.name === SSO_STATE_COOKIE)?.value ?? '';
    const code = `c-${String(Math.random())}`;
    codes.set(code, url.searchParams.get('nonce') ?? '');
    nextIdentity = { sub: `sub-${email}`, email, email_verified: true, name: email };
    const state = url.searchParams.get('state') ?? '';
    return http(
      'GET',
      `auth/sso/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      { cookie: `${SSO_STATE_COOKIE}=${binding}` },
    );
  };
  const connection = async (org: string, token: string | undefined, allowedDomains: string[]) => {
    const res = await http('POST', `orgs/${org}/sso`, {
      token,
      body: {
        name: `${org} IdP`,
        issuer: idpUrl,
        clientId: 'dirouter',
        clientSecret: 'secret',
        allowedDomains,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ id: string }>().id;
  };

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    idp.get('/.well-known/openid-configuration', () => ({
      issuer: idpUrl,
      authorization_endpoint: `${idpUrl}/authorize`,
      token_endpoint: `${idpUrl}/token`,
      jwks_uri: `${idpUrl}/jwks`,
    }));
    idp.get('/jwks', () => ({ keys: [jwk] }));
    idp.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );
    idp.post<{ Body: Record<string, string> }>('/token', async (req, reply) => {
      const nonce = codes.get(req.body.code ?? '');
      if (nonce === undefined) return reply.status(400).send({ error: 'invalid_grant' });
      codes.delete(req.body.code ?? '');
      const idToken = await new SignJWT({ nonce, ...nextIdentity })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(idpUrl)
        .setAudience('dirouter')
        .setSubject(String(nextIdentity.sub))
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
      return { id_token: idToken, access_token: 'x', token_type: 'Bearer' };
    });
    await idp.listen({ port: 0, host: '127.0.0.1' });
    const address = idp.server.address();
    idpUrl = `http://127.0.0.1:${String(typeof address === 'object' && address ? address.port : 0)}`;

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
        PUBLIC_DASHBOARD_URL: 'http://app.example.test',
      }),
    );
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, sso_connections, sso_domains, organizations CASCADE',
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    vi.spyOn(app.get(DnsTxtResolver), 'resolve').mockImplementation((name) => {
      const records = txt.get(name);
      if (!records)
        return Promise.reject(
          Object.assign(new Error('queryTxt ENOTFOUND'), { code: 'ENOTFOUND' }),
        );
      return Promise.resolve(records);
    });

    const setup = await http('POST', 'auth/setup', {
      body: {
        organizationName: 'Operator',
        name: 'Operator',
        email: 'owner@operator.example.test',
        password: PW,
      },
    });
    tokens.platform = setup.json<{ accessToken: string }>().accessToken;
    const passwordHash = (await db().user.findFirstOrThrow()).passwordHash;
    for (const name of ['corp', 'rival']) {
      await db().organization.create({
        data: {
          id: `org_${name}`,
          name,
          slug: name,
          memberships: {
            create: {
              id: `mem_${name}_owner`,
              role: 'OWNER',
              user: {
                create: {
                  id: `usr_${name}_owner`,
                  email: `owner@${name}-admin.example.test`,
                  name: `${name} owner`,
                  passwordHash,
                },
              },
            },
          },
        },
      });
      tokens[name] = (
        await http('POST', 'auth/login', {
          body: { email: `owner@${name}-admin.example.test`, password: PW },
        })
      ).json<{ accessToken: string }>().accessToken;
    }
  });

  afterAll(async () => {
    await app.close();
    await idp.close();
  });

  it('a listed domain signs nobody in until its organization proves it by DNS', async () => {
    const corp = await connection('org_corp', tokens.corp, ['corp.example.test']);
    const [pending] = await domains('org_corp', tokens.corp);
    expect(pending).toMatchObject({
      domain: 'corp.example.test',
      txtName: '_dirouter-challenge.corp.example.test',
      verified: false,
    });
    expect(pending?.txtValue).toMatch(/^dirouter-domain-verification=[A-Za-z0-9_-]{20,}$/);

    // Inert: the login page does not offer it, and the identity provider provisions nobody.
    expect(await lookup('alice@corp.example.test')).toBeNull();
    const refused = await signIn(corp, 'alice@corp.example.test');
    expect(refused.statusCode).toBe(403);
    expect(await db().user.count({ where: { email: 'alice@corp.example.test' } })).toBe(0);

    // A missing record is refused, and the attempt is on the record.
    const missing = await http('POST', 'orgs/org_corp/sso/domains/corp.example.test/verify', {
      token: tokens.corp,
    });
    expect(missing.statusCode).toBe(400);
    expect(
      await db().auditLog.count({
        where: { organizationId: 'org_corp', action: 'sso.domain_verification_failed' },
      }),
    ).toBe(1);

    // The record, split into two strings as DNS may deliver it, verifies the domain.
    const value = pending?.txtValue ?? '';
    txt.set('_dirouter-challenge.corp.example.test', [
      ['unrelated'],
      [value.slice(0, 20), value.slice(20)],
    ]);
    const verified = await http('POST', 'orgs/org_corp/sso/domains/corp.example.test/verify', {
      token: tokens.corp,
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json()).toMatchObject({ domain: 'corp.example.test', verified: true });
    expect(
      await db().auditLog.count({
        where: { organizationId: 'org_corp', action: 'sso.domain_verified' },
      }),
    ).toBe(1);

    expect(await lookup('alice@corp.example.test')).toMatchObject({ connectionId: corp });
    const signedIn = await signIn(corp, 'alice@corp.example.test');
    expect(signedIn.statusCode, signedIn.body).toBe(200);
    expect(signedIn.json()).toMatchObject({ organizationId: 'org_corp' });
  });

  it('another organization cannot claim a verified domain, even with a record of its own', async () => {
    // Listing the domain is allowed, but it stays inert for this organization.
    const rival = await connection('org_rival', tokens.rival, ['corp.example.test']);
    const [own] = await domains('org_rival', tokens.rival);
    expect(own).toMatchObject({ domain: 'corp.example.test', verified: false });
    txt.set('_dirouter-challenge.corp.example.test', [[own?.txtValue ?? '']]);
    const claim = await http('POST', 'orgs/org_rival/sso/domains/corp.example.test/verify', {
      token: tokens.rival,
    });
    expect(claim.statusCode).toBe(409);
    // The login page still sends corp's users to corp, and the rival's provider cannot sign them
    // in (or create them) through its own connection.
    expect((await lookup('bob@corp.example.test'))?.connectionId).not.toBe(rival);
    expect((await signIn(rival, 'bob@corp.example.test')).statusCode).toBe(403);
    expect(await db().user.count({ where: { email: 'bob@corp.example.test' } })).toBe(0);

    // Once corp's connections stop listing the domain, its verification is released.
    const [corpConnection] = (await http('GET', 'orgs/org_corp/sso', { token: tokens.corp })).json<
      { id: string }[]
    >();
    expect(
      (
        await http('PATCH', `orgs/org_corp/sso/${corpConnection?.id ?? ''}`, {
          token: tokens.corp,
          body: { allowedDomains: ['corp-new.example.test'] },
        })
      ).statusCode,
    ).toBe(200);
    expect((await domains('org_corp', tokens.corp)).map((d) => d.domain)).toEqual([
      'corp-new.example.test',
    ]);
    const second = await http('POST', 'orgs/org_rival/sso/domains/corp.example.test/verify', {
      token: tokens.rival,
    });
    expect(second.statusCode, second.body).toBe(200);
    expect(await lookup('bob@corp.example.test')).toMatchObject({ connectionId: rival });
  });

  it('only an owner verifies, and a domain no connection lists cannot be verified', async () => {
    await db().user.create({
      data: {
        id: 'usr_corp_admin',
        email: 'admin@corp-admin.example.test',
        name: 'corp admin',
        passwordHash: (await db().user.findFirstOrThrow()).passwordHash,
        memberships: {
          create: { id: 'mem_corp_admin', organizationId: 'org_corp', role: 'ADMIN' },
        },
      },
    });
    const admin = (
      await http('POST', 'auth/login', {
        body: { email: 'admin@corp-admin.example.test', password: PW },
      })
    ).json<{ accessToken: string }>().accessToken;
    expect(
      (
        await http('POST', 'orgs/org_corp/sso/domains/corp-new.example.test/verify', {
          token: admin,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await http('POST', 'orgs/org_corp/sso/domains/unlisted.example.test/verify', {
          token: tokens.corp,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("the platform organization's domains count as verified when added", async () => {
    const platform =
      (await http('GET', 'auth/me', { token: tokens.platform })).json<{
        organizations: { id: string }[];
      }>().organizations[0]?.id ?? '';
    await connection(platform, tokens.platform, ['operator.example.test', 'corp.example.test']);
    expect(await domains(platform, tokens.platform)).toEqual([
      // A domain another organization verified first stays theirs, and inert here.
      expect.objectContaining({ domain: 'corp.example.test', verified: false }),
      expect.objectContaining({ domain: 'operator.example.test', verified: true }),
    ]);
    const before = await db().ssoDomain.findFirstOrThrow({
      where: { domain: 'corp.example.test', verifiedAt: { not: null } },
    });
    expect(before.organizationId).toBe('org_rival');
  });
});
