/**
 * Per-user MCP connections and the token vault (card 38.1), against the OAuth-protected fake MCP
 * server of mock-provider (`/mcp-oauth/personal…` shows every subject its own data).
 */
import { MOCK_OAUTH_CLIENT } from '@dirouter/mock-provider/mcp';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { decrypt, encrypt, prefixedId } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../bootstrap.js';
import { TokenService } from '../auth/crypto.js';
import { ENV, type Env, envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const INTERNAL = 'i'.repeat(32);
const JWT_SECRET = 'j'.repeat(32);

interface Connection {
  serverId: string;
  status: string;
  expiresAt: string | null;
  lastRefreshedAt: string | null;
}

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('per-user MCP connections (card 38.1)', () => {
  let app: NestFastifyApplication;
  const mock = buildMock();
  let mockRoot = '';
  let org = '';
  let serverId = '';
  const tokens: Record<string, string> = {};
  const users: Record<string, string> = {};

  const http = () => app.getHttpAdapter().getInstance();
  const call = (who: string, method: string, url: string, body?: unknown) =>
    http().inject({
      method: method as 'GET',
      url: `/api/v1/orgs/${org}/${url}`,
      headers: { authorization: `Bearer ${tokens[who] ?? ''}` },
      ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
    });
  const internal = (path: string, body: object, token = INTERNAL) =>
    http().inject({
      method: 'POST',
      url: `/internal/mcp/${path}`,
      headers: { authorization: `Bearer ${token}` },
      payload: body,
    });
  const stats = async () =>
    (await (await fetch(`${mockRoot}/__oauth/stats`)).json()) as Record<string, number>;

  /** The user consents at the (mock) authorization server: `mock_user` stands for who signs in. */
  async function connect(who: string, iss?: string | null) {
    const started = await call(who, 'POST', `mcp/connections/${serverId}/authorize`, {
      redirectUri: 'http://localhost:5174/app/connections',
    });
    expect(started.statusCode).toBe(200);
    const url = new URL(started.json<{ authorizationUrl: string }>().authorizationUrl);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      code_challenge_method: 'S256',
      resource: `${mockRoot}/mcp-oauth/personal`,
      client_id: MOCK_OAUTH_CLIENT.clientId,
    });
    url.searchParams.set('mock_user', who);
    const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '');
    const issued = back.searchParams.get('iss');
    return call(who, 'POST', `mcp/connections/${serverId}/callback`, {
      code: back.searchParams.get('code'),
      state: back.searchParams.get('state'),
      ...(iss === null ? {} : { iss: iss ?? issued }),
    });
  }

  /** What the MCP server itself shows to the bearer of `token`. */
  async function mcpAs(token: string, tool: string): Promise<{ tools: string[]; text?: string }> {
    const url = `${mockRoot}/mcp-oauth/personal`;
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
    const init = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {} },
      }),
    });
    if (init.status === 401) return { tools: [] };
    const session = { ...headers, 'mcp-session-id': init.headers.get('mcp-session-id') ?? '' };
    const tools: string[] = [];
    for (let cursor: string | undefined = '0'; cursor !== undefined;) {
      const page = (await (
        await fetch(url, {
          method: 'POST',
          headers: session,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor } }),
        })
      ).json()) as { result: { tools: { name: string }[]; nextCursor?: string } };
      tools.push(...page.result.tools.map((t) => t.name));
      cursor = page.result.nextCursor;
    }
    const result = (await (
      await fetch(url, {
        method: 'POST',
        headers: session,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: tool, arguments: {} },
        }),
      })
    ).json()) as { result?: { content: { text: string }[] } };
    return { tools, ...(result.result ? { text: result.result.content[0]?.text } : {}) };
  }

  const tokenFor = async (who: string, rejected?: string) => {
    const res = await internal('user-token', {
      organizationId: org,
      serverId,
      userId: users[who],
      ...(rejected ? { rejected } : {}),
    });
    return { status: res.statusCode, body: res.json<Record<string, string>>() };
  };

  beforeAll(async () => {
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const address = mock.server.address();
    mockRoot = `http://127.0.0.1:${String(typeof address === 'object' && address ? address.port : 0)}`;
    app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        VALKEY_URL,
        MASTER_KEY: 'k7bWJ0r9vE3pTg8m4m7Jx2q5Yh1Lk0Zs8d3Fv6Nc2aA=',
        KEY_PEPPER: 'q'.repeat(32),
        JWT_SECRET,
        INTERNAL_TOKEN: INTERNAL,
        PUBLIC_DASHBOARD_URL: 'https://dash.test',
        PUBLIC_PORTAL_URL: 'http://localhost:5174',
      }),
    );
    const db = app.get(PrismaService).client;
    await db.$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, api_keys, projects, mcp_servers, mcp_user_connections, mcp_tool_calls, wallet_transactions, wallets, organizations CASCADE',
    );
    await app.init();
    await http().ready();
    tokens.alice = (
      await http().inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          organizationName: 'Per user',
          name: 'Alice',
          email: 'alice@example.com',
          password: 'a-long-enough-password',
        },
      })
    ).json<{ accessToken: string }>().accessToken;
    const me = (
      await http().inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${tokens.alice}` },
      })
    ).json<{ id: string; organizations: { id: string }[] }>();
    org = me.organizations[0]?.id ?? '';
    users.alice = me.id;
    // Bob is a plain member of the same organization, signed in with his own session token.
    const bob = prefixedId('usr');
    await db.user.create({
      data: { id: bob, email: 'bob@example.com', name: 'Bob', passwordHash: 'x' },
    });
    await db.membership.create({
      data: { id: prefixedId('mem'), userId: bob, organizationId: org, role: 'MEMBER' },
    });
    users.bob = bob;
    tokens.bob = await new TokenService(JWT_SECRET).signAccess({
      sub: bob,
      email: 'bob@example.com',
    });

    const created = await call('alice', 'POST', 'mcp/servers', {
      name: 'Personal',
      slug: 'personal',
      url: `${mockRoot}/mcp-oauth/personal`,
      oauth: {
        grantType: 'authorization_code',
        clientId: MOCK_OAUTH_CLIENT.clientId,
        clientSecret: MOCK_OAUTH_CLIENT.clientSecret,
        scope: 'mcp',
        perUser: true,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ oauth: { perUser: true, connected: false } });
    serverId = created.json<{ id: string }>().id;
  });

  afterAll(async () => {
    await app.close();
    await mock.close();
  });

  it('per-user OAuth needs the authorization code grant', async () => {
    const res = await call('alice', 'POST', 'mcp/servers', {
      name: 'Bad',
      slug: 'bad',
      url: `${mockRoot}/mcp-oauth/personal`,
      oauth: { grantType: 'client_credentials', clientId: 'x', perUser: true },
    });
    expect(res.statusCode).toBe(422);
  });

  it('sends the authorization code only to the dashboard or the portal', async () => {
    const authorize = (redirectUri: string) =>
      call('alice', 'POST', `mcp/connections/${serverId}/authorize`, { redirectUri });
    for (const redirectUri of [
      'https://evil.example/app/connections',
      'https://dash.test.evil.example/mcp',
      'https://dash.test:8443/mcp',
      'http://dash.test/mcp',
      'http://localhost:5175/app/connections',
    ]) {
      const res = await authorize(redirectUri);
      expect(res.statusCode, redirectUri).toBe(422);
      expect(res.body).not.toContain('authorizationUrl');
    }
    for (const redirectUri of ['https://dash.test/mcp', 'http://localhost:5174/app/connections']) {
      const res = await authorize(redirectUri);
      expect(res.statusCode, redirectUri).toBe(200);
      const url = new URL(res.json<{ authorizationUrl: string }>().authorizationUrl);
      expect(url.searchParams.get('redirect_uri')).toBe(redirectUri);
    }
  });

  it('checks the issuer of the authorization response (RFC 9207)', async () => {
    expect((await connect('alice', 'https://evil.example/oauth')).statusCode).toBe(422);
    // The mock advertises authorization_response_iss_parameter_supported: iss may not be dropped.
    expect((await connect('alice', null)).statusCode).toBe(422);
  });

  it('two users on one MCP server each see only their own data', async () => {
    for (const who of ['alice', 'bob']) {
      const connected = await connect(who);
      expect(connected.statusCode).toBe(200);
      expect(connected.json()).toMatchObject({ serverId, status: 'connected' });
    }
    const mine = await call('bob', 'GET', 'mcp/connections');
    expect(mine.json<Connection[]>()).toMatchObject([{ serverId, status: 'connected' }]);
    // The vault hands each user their own token, and the server shows each only their data.
    const alice = await tokenFor('alice');
    const bob = await tokenFor('bob');
    expect(alice.status).toBe(200);
    expect(alice.body.accessToken).not.toBe(bob.body.accessToken);
    const asAlice = await mcpAs(alice.body.accessToken ?? '', 'notes');
    const asBob = await mcpAs(bob.body.accessToken ?? '', 'notes');
    expect(asAlice.text).toBe('notes of alice');
    expect(asBob.text).toBe('notes of bob');
    expect(asAlice.tools).toContain('inbox_alice');
    expect(asAlice.tools).not.toContain('inbox_bob');
    expect(asBob.tools).toContain('inbox_bob');
    expect(asBob.tools).not.toContain('inbox_alice');

    // Tokens are stored encrypted, bound to the issuer.
    const row = await app
      .get(PrismaService)
      .client.mcpUserConnection.findFirstOrThrow({ where: { serverId, userId: users.alice } });
    expect(row.accessTokenEnc).not.toContain(alice.body.accessToken ?? '');
    expect(row.issuer).toBe(`${mockRoot}/oauth`);
    // The operator sees who connected, without tokens.
    const listed = await call('alice', 'GET', `mcp/servers/${serverId}/connections`);
    expect(
      listed
        .json<{ email: string }[]>()
        .map((c) => c.email)
        .sort(),
    ).toEqual(['alice@example.com', 'bob@example.com']);
    expect(listed.body).not.toContain(alice.body.accessToken ?? '');
    // A member cannot read the server's connections.
    expect((await call('bob', 'GET', `mcp/servers/${serverId}/connections`)).statusCode).toBe(403);
  });

  it('renews an expired access token without the user, once for concurrent callers', async () => {
    const db = app.get(PrismaService).client;
    const before = await tokenFor('alice');
    // Time passes: the access token is past its expiry, and the server no longer takes it.
    await db.mcpUserConnection.update({
      where: { serverId_userId: { serverId, userId: users.alice ?? '' } },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    await fetch(`${mockRoot}/__oauth/revoke`, { method: 'POST' });
    expect((await mcpAs(before.body.accessToken ?? '', 'notes')).text).toBeUndefined();
    const refreshes = (await stats()).refresh_token ?? 0;
    // Two gateway replicas ask at once: one renewal, both get the new token.
    const [one, two] = await Promise.all([tokenFor('alice'), tokenFor('alice')]);
    expect(one.status).toBe(200);
    expect(one.body.accessToken).toBe(two.body.accessToken);
    expect(one.body.accessToken).not.toBe(before.body.accessToken);
    expect((await stats()).refresh_token).toBe(refreshes + 1);
    expect((await mcpAs(one.body.accessToken ?? '', 'notes')).text).toBe('notes of alice');
    const row = await db.mcpUserConnection.findFirstOrThrow({
      where: { serverId, userId: users.alice },
    });
    expect(row.lastRefreshedAt).not.toBeNull();
    expect(row.expiresAt?.getTime()).toBeGreaterThan(Date.now());

    // The server refused a token the vault thought valid (revoked early): the gateway reports
    // it and gets a fresh one; the refresh token rotated, and the new one works.
    await fetch(`${mockRoot}/__oauth/revoke`, { method: 'POST' });
    const again = await tokenFor('alice', one.body.accessToken);
    expect(again.body.accessToken).not.toBe(one.body.accessToken);
    expect((await mcpAs(again.body.accessToken ?? '', 'notes')).text).toBe('notes of alice');
    expect((await stats()).refresh_token).toBe(refreshes + 2);
  });

  it('revoking the connection removes the token from the vault', async () => {
    const db = app.get(PrismaService).client;
    const revokedBefore = (await stats()).revoked ?? 0;
    expect((await call('bob', 'DELETE', `mcp/connections/${serverId}`)).statusCode).toBe(204);
    expect(
      await db.mcpUserConnection.findFirst({ where: { serverId, userId: users.bob } }),
    ).toBeNull();
    // Its refresh token is revoked at the authorization server as well (RFC 7009); its access
    // token too, unless the server already dropped it (the previous test revoked them all).
    expect((await stats()).revoked).toBeGreaterThanOrEqual(revokedBefore + 1);
    const gone = await tokenFor('bob');
    expect(gone.status).toBe(404);
    expect(gone.body).toMatchObject({
      error: 'not_connected',
      connectUrl: `https://dash.test/mcp?connect=${serverId}`,
    });
    expect((await call('bob', 'GET', 'mcp/connections')).json<Connection[]>()).toMatchObject([
      { serverId, status: 'not_connected' },
    ]);
    // An administrator can revoke someone else's connection too.
    expect(
      (await call('alice', 'DELETE', `mcp/servers/${serverId}/connections/${users.alice}`))
        .statusCode,
    ).toBe(204);
    expect(await db.mcpUserConnection.count({ where: { serverId } })).toBe(0);
    const audit = await db.auditLog.findMany({
      where: { targetId: serverId, action: { startsWith: 'mcp_connection.' } },
    });
    expect(audit.map((a) => a.action)).toContain('mcp_connection.revoked');
  });

  it('revoking waits for a renewal in flight and revokes the tokens it rotated to', async () => {
    const db = app.get(PrismaService).client;
    const env = app.get<Env>(ENV);
    expect((await connect('alice')).statusCode).toBe(200);
    const where = { serverId_userId: { serverId, userId: users.alice ?? '' } };
    const aad = `mcp-user-rt:${serverId}:${users.alice ?? ''}`;
    const before = await db.mcpUserConnection.findUniqueOrThrow({ where });
    const original = decrypt(env.MASTER_KEY, before.refreshTokenEnc ?? '', aad);
    // What reaches the authorization server's revocation endpoint (RFC 7009).
    const revoked: string[] = [];
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/oauth/revoke') && typeof init?.body === 'string')
        revoked.push(new URLSearchParams(init.body).get('token') ?? '');
      return realFetch(input, init);
    });
    try {
      // A gateway replica renews the token: it holds the row lock while the refresh token rotates.
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => undefined;
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const renewal = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM mcp_user_connections WHERE server_id = ${serverId} AND user_id = ${users.alice} FOR UPDATE`;
          await tx.mcpUserConnection.update({
            where,
            data: { refreshTokenEnc: encrypt(env.MASTER_KEY, 'rt-rotated-in-flight', aad) },
          });
          locked();
          await released;
        },
        { timeout: 30_000 },
      );
      await isLocked;
      const revoking = call('alice', 'DELETE', `mcp/connections/${serverId}`);
      // The revocation waits on the row lock (looked at until a deadline, not for a fixed time).
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [waiting] = await db.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%mcp_user_connections%'`;
        if ((waiting?.n ?? 0) > 0) break;
        if (Date.now() > deadline) throw new Error('the revocation never waited for the lock');
        await new Promise((r) => setTimeout(r, 20));
      }
      release();
      await renewal;
      expect((await revoking).statusCode).toBe(204);
    } finally {
      spy.mockRestore();
    }
    expect(await db.mcpUserConnection.findUnique({ where })).toBeNull();
    // The refresh token the renewal rotated to is the one revoked, not the one it replaced.
    expect(revoked).toContain('rt-rotated-in-flight');
    expect(revoked).not.toContain(original);
  });

  it('maps a session token to its member for the gateway, and guards the internal API', async () => {
    const res = await internal('user', { organizationId: org, userToken: tokens.bob });
    expect(res.json()).toEqual({ userId: users.bob });
    expect(
      (await internal('user', { organizationId: 'org_other', userToken: tokens.bob })).statusCode,
    ).toBe(401);
    expect(
      (await internal('user', { organizationId: org, userToken: 'not-a-jwt' })).statusCode,
    ).toBe(401);
    expect(
      (await internal('user-token', { organizationId: org, serverId, userId: 'x' }, 'wrong'))
        .statusCode,
    ).toBe(404);
  });

  it('a member who leaves loses their connections, and the vault refuses a non-member', async () => {
    const db = app.get(PrismaService).client;
    const where = { serverId_userId: { serverId, userId: users.bob ?? '' } };
    // Removed by an administrator: the connection leaves the vault, its tokens are revoked.
    expect((await connect('bob')).statusCode).toBe(200);
    const token = (await tokenFor('bob')).body.accessToken ?? '';
    expect((await mcpAs(token, 'notes')).text).toBe('notes of bob');
    const revokedBefore = (await stats()).revoked ?? 0;
    expect((await call('alice', 'DELETE', `members/${users.bob ?? ''}`)).statusCode).toBe(204);
    expect(await db.mcpUserConnection.findUnique({ where })).toBeNull();
    expect((await stats()).revoked).toBeGreaterThanOrEqual(revokedBefore + 2);
    expect((await mcpAs(token, 'notes')).text).toBeUndefined();
    expect((await tokenFor('bob')).status).toBe(404);
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'member.removed', targetId: users.bob },
    });
    expect(audit.diff).toMatchObject({ mcpConnectionsRevoked: 1 });

    // Gone some other way (SCIM, a direct change): the vault hands out nothing and drops it.
    const membership = await db.membership.create({
      data: { id: prefixedId('mem'), userId: users.bob ?? '', organizationId: org, role: 'MEMBER' },
    });
    expect((await connect('bob')).statusCode).toBe(200);
    await db.membership.delete({ where: { id: membership.id } });
    const refused = await tokenFor('bob');
    expect(refused.status).toBe(404);
    expect(refused.body).toMatchObject({ error: 'not_connected' });
    expect(await db.mcpUserConnection.findUnique({ where })).toBeNull();
  });
});
