/**
 * Card 38.1 on the gateway: an MCP server set to per-user OAuth is reached with each caller's own
 * connection. The token vault's internal API (control API) is played by a fake behind
 * `VaultClient`, holding tokens the mock authorization server issued to each subject.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput } from '@dirouter/contracts';
import { MOCK_OAUTH_CLIENT } from '@dirouter/mock-provider/mcp';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, encrypt, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildGateway } from '../server.js';
import { MODERN_PROTOCOL } from './protocol.js';
import { VaultClient } from './vault.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const pepper = 'p'.repeat(32);
const KEYS = {
  alice: 'dr-mcp-user-alice1',
  bob: 'dr-mcp-user-bob001',
  carol: 'dr-mcp-user-carol1',
  nobody: 'dr-mcp-user-nobody',
};
const CONNECT_URL = 'https://portal.test/app/connections?connect=mcp-personal';

interface Rpc {
  result?: Record<string, unknown> & {
    tools?: { name: string }[];
    content?: { text: string }[];
  };
  error?: { code: number; message: string; data?: { elicitations?: { url: string }[] } };
}

describe('per-user MCP connections through the gateway (card 38.1)', () => {
  const mock = buildMock();
  let gw: ReturnType<typeof buildGateway>;
  let base = '';
  let mockRoot = '';
  /** The fake vault: each subject's tokens, renewed with their refresh token. */
  const vault = new Map<string, { access: string; refresh: string }>();
  const vaultStats = { refreshes: 0, rejected: 0 };

  async function consent(subject: string) {
    const resource = `${mockRoot}/mcp-oauth/personal`;
    const verifier = randomBytes(32).toString('base64url');
    const authorize = new URL(`${mockRoot}/oauth/authorize`);
    for (const [k, v] of Object.entries({
      response_type: 'code',
      client_id: MOCK_OAUTH_CLIENT.clientId,
      redirect_uri: 'http://localhost/cb',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource,
      mock_user: subject,
    }))
      authorize.searchParams.set(k, v);
    const location = (await fetch(authorize, { redirect: 'manual' })).headers.get('location');
    const code = new URL(location ?? '').searchParams.get('code') ?? '';
    return grant({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: 'http://localhost/cb',
      resource,
    });
  }

  async function grant(params: Record<string, string>) {
    const res = await fetch(`${mockRoot}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...params,
        client_id: MOCK_OAUTH_CLIENT.clientId,
        client_secret: MOCK_OAUTH_CLIENT.clientSecret,
      }).toString(),
    });
    const body = (await res.json()) as { access_token: string; refresh_token: string };
    return { access: body.access_token, refresh: body.refresh_token };
  }

  /** The control API's internal vault endpoints, as the gateway calls them. */
  const fakeControlApi = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      string
    >;
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url.endsWith('/internal/mcp/user'))
      return body.userToken === 'session-token-of-bob'
        ? json(200, { userId: 'bob' })
        : json(401, { error: 'unauthenticated' });
    const tokens = vault.get(body.userId ?? '');
    if (!tokens) return json(404, { error: 'not_connected', connectUrl: CONNECT_URL });
    if (body.rejected === tokens.access) {
      vaultStats.rejected++;
      vaultStats.refreshes++;
      const renewed = await grant({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh,
        resource: `${mockRoot}/mcp-oauth/personal`,
      });
      vault.set(body.userId ?? '', renewed);
      return json(200, {
        accessToken: renewed.access,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    return json(200, {
      accessToken: tokens.access,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }) as typeof fetch;

  const post = (key: string, body: object, headers: Record<string, string> = {}) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const rpc = async (key: string, method: string, params?: object, headers = {}) =>
    (await (
      await post(key, { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }, headers)
    ).json()) as Rpc;
  const tools = async (key: string, headers = {}) =>
    ((await rpc(key, 'tools/list', undefined, headers)).result?.tools ?? []).map((t) => t.name);
  const notes = async (key: string, headers = {}) =>
    rpc(key, 'tools/call', { name: 'personal__notes', arguments: {} }, headers);

  beforeAll(async () => {
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    vault.set('alice', await consent('alice'));
    vault.set('bob', await consent('bob'));
    const keyring = parseKeyring(generateKey());
    const key = (raw: string, id: string, userId?: string) => ({
      id,
      hash: hashApiKey(raw, pepper),
      prefix: id,
      organizationId: 'org',
      teamId: null,
      projectId: 'prj',
      ...(userId ? { userId } : {}),
      enabled: true,
      expiresAt: null,
      mcpTools: [],
    });
    const snapshot: ConfigSnapshotInput = {
      schemaVersion: 1,
      version: 1,
      generatedAt: new Date().toISOString(),
      providers: [],
      models: [],
      combos: [],
      aliases: [],
      virtualKeys: [
        key(KEYS.alice, 'vk-alice', 'alice'),
        key(KEYS.bob, 'vk-bob', 'bob'),
        key(KEYS.carol, 'vk-carol', 'carol'),
        key(KEYS.nobody, 'vk-nobody'),
      ],
      mcpServers: [
        {
          id: 'mcp-personal',
          organizationId: 'org',
          slug: 'personal',
          transport: 'streamable-http',
          url: `${mockRoot}/mcp-oauth/personal`,
          enabled: true,
          oauth: encrypt(
            keyring,
            JSON.stringify({
              grantType: 'authorization_code',
              clientId: MOCK_OAUTH_CLIENT.clientId,
              perUser: true,
            }),
            'mcp-oauth:mcp-personal',
          ),
        },
        {
          id: 'mcp-shared',
          organizationId: 'org',
          slug: 'shared',
          transport: 'streamable-http',
          url: `${mockRoot}/mcp/shared`,
          enabled: true,
        },
      ],
      settings: {},
    };
    const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-mcp-user-'));
    await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
    gw = buildGateway({
      logger,
      keyring,
      pepper,
      dataDir,
      emitUsage: () => undefined,
      mcpUserTokens: new VaultClient({
        baseUrl: 'http://control-api.test',
        internalToken: 'i'.repeat(32),
        logger,
        fetchImpl: fakeControlApi,
      }),
    });
    await gw.start();
    await gw.app.listen({ port: 0, host: '127.0.0.1' });
    const ga = gw.app.server.address();
    base = `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`;
  });

  afterAll(async () => {
    await gw.app.close();
    await mock.close();
  });

  it('two users on one MCP server each see only their own data', async () => {
    const alice = await tools(KEYS.alice);
    const bob = await tools(KEYS.bob);
    expect(alice).toContain('personal__inbox_alice');
    expect(alice).not.toContain('personal__inbox_bob');
    expect(bob).toContain('personal__inbox_bob');
    expect(bob).not.toContain('personal__inbox_alice');
    // Both still share the organization's ordinary servers.
    expect(alice).toContain('shared__echo');
    expect(bob).toContain('shared__echo');
    expect((await notes(KEYS.alice)).result?.content?.[0]?.text).toBe('notes of alice');
    expect((await notes(KEYS.bob)).result?.content?.[0]?.text).toBe('notes of bob');
    // Alice cannot call Bob's tool: on her connection it does not exist.
    const crossed = await rpc(KEYS.alice, 'tools/call', {
      name: 'personal__inbox_bob',
      arguments: {},
    });
    expect(JSON.stringify(crossed)).not.toContain('inbox of bob');

    // A key without a user reaches no per-user server...
    expect((await tools(KEYS.nobody)).some((n) => n.startsWith('personal__'))).toBe(false);
    expect((await notes(KEYS.nobody)).error?.message).toMatch(/has no user/);
    // ...unless the request names the member with their DiRouter session token.
    const asBob = { 'x-dirouter-user-token': 'session-token-of-bob' };
    expect(await tools(KEYS.nobody, asBob)).toContain('personal__inbox_bob');
    expect((await notes(KEYS.nobody, asBob)).result?.content?.[0]?.text).toBe('notes of bob');
    const forged = await post(
      KEYS.nobody,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { 'x-dirouter-user-token': 'forged' },
    );
    expect(forged.status).toBe(401);
  });

  it('an expired token is renewed without the user', async () => {
    expect((await notes(KEYS.alice)).result?.content?.[0]?.text).toBe('notes of alice');
    // Every access token dies at the authorization server (expiry, early revocation).
    await fetch(`${mockRoot}/__oauth/revoke`, { method: 'POST' });
    const before = { ...vaultStats };
    // The server answers 401; the gateway hands the rejected token back and the vault renews it.
    expect((await notes(KEYS.alice)).result?.content?.[0]?.text).toBe('notes of alice');
    expect(vaultStats.rejected).toBe(before.rejected + 1);
    expect(vaultStats.refreshes).toBe(before.refreshes + 1);
    // Bob's connection is renewed on its own, separately.
    expect((await notes(KEYS.bob)).result?.content?.[0]?.text).toBe('notes of bob');
    expect(vaultStats.refreshes).toBe(before.refreshes + 2);
  });

  it('sends a user without a connection to "My connections"', async () => {
    // 2025-11-25 client with URL elicitation: "URL elicitation required" (-32042).
    const init = await post(KEYS.carol, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: { elicitation: { url: {} } } },
    });
    const headers = {
      'mcp-session-id': init.headers.get('mcp-session-id') ?? '',
      'mcp-protocol-version': '2025-11-25',
    };
    const legacy = await notes(KEYS.carol, headers);
    expect(legacy.error?.code).toBe(-32042);
    expect(legacy.error?.data?.elicitations?.[0]?.url).toBe(CONNECT_URL);

    // A modern client gets it as an input_required URL elicitation; its retry runs the call again.
    const modern = (caps: object, extra: object = {}) =>
      post(
        KEYS.carol,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'personal__notes',
            arguments: {},
            ...extra,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
              'io.modelcontextprotocol/clientCapabilities': caps,
            },
          },
        },
        {
          'mcp-protocol-version': MODERN_PROTOCOL,
          'mcp-method': 'tools/call',
          'mcp-name': 'personal__notes',
        },
      );
    const asked = (await (await modern({ elicitation: { url: {} } })).json()) as Rpc;
    expect(asked.result).toMatchObject({
      resultType: 'input_required',
      inputRequests: {
        url_0: { method: 'elicitation/create', params: { mode: 'url', url: CONNECT_URL } },
      },
    });
    // Without URL elicitation the modern client is told what it lacks.
    const lacking = await modern({});
    expect(lacking.status).toBe(400);
    expect(((await lacking.json()) as Rpc).error?.code).toBe(-32021);
    // Carol connects in the meantime, then retries.
    vault.set('carol', await consent('carol'));
    const retried = (await (
      await modern(
        { elicitation: { url: {} } },
        {
          inputResponses: { url_0: { action: 'accept' } },
          requestState: asked.result?.requestState,
        },
      )
    ).json()) as Rpc;
    expect(retried.result?.content?.[0]?.text).toBe('notes of carol');
  });
});
