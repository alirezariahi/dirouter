/**
 * Card 38.1: per-user MCP connections and the token vault. A server behind the mock's OAuth is set
 * to per-user OAuth; two members connect with their own accounts ("My connections") and each sees
 * only their own data; an expired token is renewed without the user; a user without a connection
 * is sent to "My connections"; revoking removes the token from the vault.
 */
import assert from 'node:assert/strict';

import { McpError } from '@modelcontextprotocol/sdk/types.js';

import { request, sql, urls, waitFor } from '../harness.mjs';

export async function register({
  scenario,
  org,
  TAG,
  MOCK,
  PORTAL_URL,
  operatorId,
  key,
  member,
  mcpServer,
  rpc,
  toolNames,
  sdkClient,
}) {
  let setup;
  /** The per-user server, the operator (alice) and a member (bob) with a key each. */
  async function prepared() {
    if (setup) return setup;
    const server = await mcpServer('pu', `/mcp-oauth/personal${TAG}`, {
      oauth: {
        grantType: 'authorization_code',
        clientId: 'mock-client',
        clientSecret: 'mock-client-pass',
        scope: 'mcp',
        perUser: true,
      },
    });
    const bob = await member('MEMBER');
    const tools = [`${server.slug}__*`];
    const aliceKey = await key('pu-alice', { mcpTools: tools });
    const bobKey = await key('pu-bob', { mcpTools: tools }, bob.org);
    setup = { server, bob, aliceKey, bobKey, subjects: { alice: `alice${TAG}`, bob: `bob${TAG}` } };
    return setup;
  }

  /**
   * "Connect" on My connections: the control API's authorization URL, the mock's sign-in as
   * `subject` (it approves at once), then the callback with code, state and iss. The browser
   * reaches the mock through Traefik; the issuer it reports is mapped back to the address the
   * control API discovered inside the stack.
   */
  async function connect(call, serverId, subject) {
    const { authorizationUrl } = (
      await call(
        'POST',
        `mcp/connections/${serverId}/authorize`,
        { redirectUri: `${PORTAL_URL}/app/connections` },
        200,
      )
    ).body;
    const url = new URL(authorizationUrl.replace(MOCK, urls.mock));
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('resource'), 'the RFC 8707 resource indicator');
    url.searchParams.set('mock_user', subject);
    const approve = await fetch(url, { redirect: 'manual' });
    const back = new URL(approve.headers.get('location'));
    const answer = (code, iss) =>
      call(
        'POST',
        `mcp/connections/${serverId}/callback`,
        { code, state: back.searchParams.get('state'), iss },
        null,
      );
    return { back, answer };
  }

  const text = (answer) => answer.body?.result?.content?.[0]?.text;

  await scenario(
    '38.1 two members connect their own accounts and each sees only their own tools and data',
    async () => {
      const { server, bob, aliceKey, bobKey, subjects } = await prepared();
      // A forged issuer is refused (RFC 9207), the real one connects.
      const alice = await connect(org, server.id, subjects.alice);
      const iss = alice.back.searchParams.get('iss').replace(urls.mock, MOCK);
      const forged = await alice.answer(alice.back.searchParams.get('code'), `${iss}-forged`);
      assert.ok(forged.response.status >= 400, `forged iss: ${String(forged.response.status)}`);
      const again = await connect(org, server.id, subjects.alice);
      const ok = await again.answer(again.back.searchParams.get('code'), iss);
      assert.equal(ok.response.status, 200, ok.text);
      const viaBob = await connect(bob.org, server.id, subjects.bob);
      const okBob = await viaBob.answer(viaBob.back.searchParams.get('code'), iss);
      assert.equal(okBob.response.status, 200, okBob.text);

      // My connections lists the server and the caller's own connection.
      const mine = (await org('GET', 'mcp/connections')).body;
      const entry = JSON.stringify(mine.find?.((c) => JSON.stringify(c).includes(server.id)));
      assert.match(entry, /connected|active/, `alice's connection: ${entry}`);

      // The vault holds encrypted tokens, one row per user.
      const rows = await sql(
        `SELECT user_id || '|' || status || '|' || (access_token_enc IS NOT NULL) FROM mcp_user_connections WHERE server_id = '${server.id}' ORDER BY user_id`,
      );
      assert.deepEqual(
        rows.split('\n').sort(),
        [`${bob.id}|connected|true`, `${operatorId}|connected|true`].sort(),
      );

      // Each user sees their own inbox tool, never the other's, and their own notes.
      const aliceTools = await waitFor('alice to see her tools', async () => {
        const names = await toolNames(aliceKey.key);
        return names.includes(`${server.slug}__inbox_${subjects.alice}`) ? names : undefined;
      });
      assert.ok(!aliceTools.some((n) => n.includes(subjects.bob)), aliceTools.join());
      const bobTools = await toolNames(bobKey.key);
      assert.ok(bobTools.includes(`${server.slug}__inbox_${subjects.bob}`), bobTools.join());
      assert.ok(!bobTools.some((n) => n.includes(subjects.alice)), bobTools.join());
      const notes = (raw, headers) =>
        rpc(raw, 'tools/call', { name: `${server.slug}__notes`, arguments: {} }, { headers });
      assert.equal(text(await notes(aliceKey.key)), `notes of ${subjects.alice}`);
      assert.equal(text(await notes(bobKey.key)), `notes of ${subjects.bob}`);

      // One application key acting for a signed-in member: X-DiRouter-User-Token picks the user.
      const asBob = await notes(aliceKey.key, { 'x-dirouter-user-token': await bob.user.token() });
      assert.equal(text(asBob), `notes of ${subjects.bob}`);
      const forgedUser = await notes(aliceKey.key, { 'x-dirouter-user-token': 'forged' });
      assert.equal(forgedUser.status, 401, forgedUser.text);

      // The official client sees the same through the gateway.
      const client = await sdkClient(bobKey.key);
      const listed = (await client.listTools()).tools.map((t) => t.name);
      assert.ok(listed.includes(`${server.slug}__inbox_${subjects.bob}`), listed.join());
      const inbox = await client.callTool({
        name: `${server.slug}__inbox_${subjects.bob}`,
        arguments: {},
      });
      assert.equal(inbox.content[0].text, `inbox of ${subjects.bob}: 2 unread`);
      await client.close();

      // The operator sees who connected, without tokens.
      const who = (await org('GET', `mcp/servers/${server.id}/connections`)).body;
      assert.equal(who.length, 2, JSON.stringify(who));
      assert.ok(!JSON.stringify(who).includes('at-'), 'no token in the listing');
    },
  );

  await scenario(
    '38.1 an expired or refused token is renewed with the refresh token, without the user',
    async () => {
      const { aliceKey, server, subjects } = await prepared();
      const stats = async () => (await request(`${urls.mock}/__oauth/stats`, {}, 200)).body;
      const before = await stats();
      // The authorization server drops every access token: the next call is refused upstream
      // (401), and the gateway hands the rejected token back to the vault, which renews it.
      await request(`${urls.mock}/__oauth/revoke`, { method: 'POST' }, 200);
      const answer = await rpc(aliceKey.key, 'tools/call', {
        name: `${server.slug}__notes`,
        arguments: {},
      });
      assert.equal(text(answer), `notes of ${subjects.alice}`, answer.text);
      const after = await stats();
      assert.ok(after.refresh_token > before.refresh_token, 'the vault used the refresh token');
      const renewed = await sql(
        `SELECT last_refreshed_at IS NOT NULL FROM mcp_user_connections WHERE server_id = '${server.id}' AND user_id = '${operatorId}'`,
      );
      assert.equal(renewed, 't');
    },
  );

  await scenario(
    '38.1 a user without a connection is sent to My connections (URL elicitation)',
    async () => {
      const { server } = await prepared();
      const carol = await member('MEMBER');
      const carolKey = await key('pu-carol', { mcpTools: [`${server.slug}__*`] }, carol.org);
      // The official client (2025-11-25, URL elicitation declared) gets -32042 with the link.
      const client = await sdkClient(carolKey.key, '/mcp', {
        onElicit: () => ({ action: 'decline' }),
      });
      let refused;
      try {
        await client.callTool({ name: `${server.slug}__notes`, arguments: {} });
      } catch (error) {
        refused = error;
      }
      assert.ok(refused instanceof McpError, String(refused));
      assert.equal(refused.code, -32042, refused.message);
      const elicitations = refused.data?.elicitations ?? [];
      assert.match(elicitations[0]?.url ?? '', new RegExp(`connect=${server.id}`));
      await client.close();
    },
  );

  await scenario(
    '38.1 revoking a connection removes the token from the vault and at the server',
    async () => {
      const { aliceKey, server, subjects } = await prepared();
      const revokedBefore = (await request(`${urls.mock}/__oauth/stats`, {}, 200)).body.revoked;
      await org('DELETE', `mcp/connections/${server.id}`, undefined, 204);
      assert.equal(
        await sql(
          `SELECT count(*) FROM mcp_user_connections WHERE server_id = '${server.id}' AND user_id = '${operatorId}'`,
        ),
        '0',
      );
      const revokedAfter = (await request(`${urls.mock}/__oauth/stats`, {}, 200)).body.revoked;
      assert.ok(revokedAfter > revokedBefore, 'revoked at the authorization server (RFC 7009)');
      const refused = await waitFor(
        'the gateway to stop using the revoked connection',
        async () => {
          const answer = await rpc(aliceKey.key, 'tools/call', {
            name: `${server.slug}__notes`,
            arguments: {},
          });
          return text(answer) === `notes of ${subjects.alice}` ? undefined : answer;
        },
        45_000,
      );
      assert.ok(
        refused.body?.error || refused.body?.result?.isError,
        `no data after revoking: ${refused.text.slice(0, 300)}`,
      );
      const audit = (await org('GET', 'audit?action=mcp_connection.revoked&limit=20')).body.items;
      assert.ok(
        audit.some((a) => a.targetId === server.id || JSON.stringify(a).includes(server.id)),
        'mcp_connection.revoked in the audit log',
      );
    },
  );
}
