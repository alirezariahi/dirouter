/**
 * Card 38.3: MCP 2026-07-28 with version negotiation, and elicitation and sampling passed through.
 * Clients on every revision connect through the gateway to a legacy (2025-06-18) and a modern
 * (2026-07-28) fake server; the official MCP client answers an elicitation and a sampling request
 * of an upstream server; a 2026-07-28 client goes through the multi round-trip flow.
 */
import assert from 'node:assert/strict';

import { request, urls } from '../harness.mjs';

const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export async function register({
  scenario,
  TAG,
  MODERN,
  key,
  mcpServer,
  rpc,
  modernClient,
  sdkClient,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const old = await mcpServer('old', `/mcp/elicit${TAG}`);
    const modern = await mcpServer('new', `/mcp-modern/m${TAG}`);
    const tools = [`${old.slug}__*`, `${modern.slug}__*`];
    const caller = await key('versions', { mcpTools: tools });
    const other = await key('versions-other', { mcpTools: tools });
    setup = { old, modern, caller, other };
    return setup;
  }

  await scenario(
    '38.3 clients of every revision from 2024-11-05 to 2026-07-28 connect and list tools of both eras',
    async () => {
      const { old, modern, caller } = await prepared();
      for (const version of LEGACY) {
        const init = await rpc(caller.key, 'initialize', {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: 'dirouter-e2e', version: '7' },
        });
        assert.equal(init.status, 200, init.text);
        assert.equal(init.body.result.protocolVersion, version);
        const session = init.headers.get('mcp-session-id');
        assert.ok(session, 'a sealed session id');
        const list = await rpc(
          caller.key,
          'tools/list',
          {},
          { headers: { 'mcp-session-id': session, 'mcp-protocol-version': version }, id: 2 },
        );
        const names = list.body.result.tools.map((t) => t.name);
        assert.ok(names.includes(`${old.slug}__confirm`), `${version}: ${names.join()}`);
        assert.ok(names.includes(`${modern.slug}__region`), `${version}: ${names.join()}`);
        assert.equal(list.body.result.resultType, undefined, 'no 2026-07-28 fields for legacy');
      }
      // An unknown legacy version is answered with the newest legacy one.
      const unknown = await rpc(caller.key, 'initialize', {
        protocolVersion: '2023-01-01',
        capabilities: {},
        clientInfo: { name: 'dirouter-e2e', version: '7' },
      });
      assert.equal(unknown.body.result.protocolVersion, '2025-11-25');

      // 2026-07-28: no handshake, server/discover, cache hints on results.
      const client = modernClient(caller.key);
      const discover = await client.send('server/discover');
      assert.equal(discover.status, 200, discover.text);
      assert.deepEqual(discover.body.result.supportedVersions, [MODERN, ...LEGACY]);
      assert.equal(discover.body.result.resultType, 'complete');
      assert.equal(discover.body.result.cacheScope, 'private');
      const list = await client.send('tools/list');
      assert.equal(list.body.result.resultType, 'complete');
      assert.ok(list.body.result.ttlMs > 0 && list.body.result.ttlMs <= 60_000);
      const echo = await client.send('tools/call', {
        name: `${modern.slug}__echo`,
        arguments: { text: 'modern hello' },
      });
      assert.equal(echo.body.result.content[0].text, 'modern hello');
      // The gateway spoke 2026-07-28 to the modern server: no initialize, headers on every call.
      const calls = (await request(`${urls.mock}/__mcp-modern/calls`, {}, 200)).body.filter(
        (c) => c.server === `m${TAG}`,
      );
      assert.ok(calls.length > 0, 'the modern server was called');
      assert.ok(!calls.some((c) => c.method === 'initialize'), 'no initialize upstream');
      const call = calls.find((c) => c.method === 'tools/call');
      assert.equal(call.headers['mcp-protocol-version'], MODERN);
      assert.equal(call.headers['mcp-name'], 'echo');
    },
  );

  await scenario(
    '38.3 refused 2026-07-28 requests: unknown version, header mismatch, ping, missing Mcp-Param',
    async () => {
      const { modern, caller } = await prepared();
      const client = modernClient(caller.key);
      const version = await client.send('tools/list', {}, { 'mcp-protocol-version': '2099-01-01' });
      assert.equal(version.status, 400, version.text);
      assert.ok([-32022, -32020].includes(version.body.error.code), version.text);
      const mismatch = await client.send('tools/list', {}, { 'mcp-method': 'prompts/list' });
      assert.equal(mismatch.status, 400, mismatch.text);
      assert.equal(mismatch.body.error.code, -32020);
      const ping = await client.send('ping');
      assert.equal(ping.status, 404, ping.text);
      assert.equal(ping.body.error.code, -32601);
      // x-mcp-header: the Region argument must come with its Mcp-Param-Region header.
      const region = { name: `${modern.slug}__region`, arguments: { region: 'eu-west' } };
      const missing = await client.send('tools/call', region);
      assert.equal(missing.status, 400, missing.text);
      assert.equal(missing.body.error.code, -32020);
      const routed = await client.send('tools/call', region, { 'mcp-param-region': 'eu-west' });
      assert.equal(routed.body.result.content[0].text, 'routed to eu-west', routed.text);
      // GET and DELETE are not offered.
      const get = await fetch(`${urls.gateway}/mcp`, {
        headers: { authorization: `Bearer ${caller.key}` },
      });
      assert.equal(get.status, 405);
    },
  );

  await scenario(
    '38.3 the official MCP client answers elicitation and sampling of upstream servers via the gateway',
    async () => {
      const { old, modern, caller } = await prepared();
      const asked = [];
      const client = await sdkClient(caller.key, '/mcp', {
        onElicit: (params) => {
          asked.push(params.message);
          return { action: 'accept', content: { ok: true } };
        },
        onSample: (params) => {
          asked.push(params.messages[0].content.text);
          return {
            role: 'assistant',
            content: { type: 'text', text: 'short' },
            model: 'e2e-sampler',
          };
        },
      });
      // A legacy server asks on the SSE stream of the call; a modern one the MRTR way. The
      // gateway turns both into an elicitation request for this 2025-11-25 client.
      const confirmed = await client.callTool({
        name: `${old.slug}__confirm`,
        arguments: { action: 'deploy' },
      });
      assert.equal(confirmed.content[0].text, 'confirmed: yes');
      const modernConfirmed = await client.callTool({
        name: `${modern.slug}__confirm`,
        arguments: { action: 'merge' },
      });
      assert.equal(modernConfirmed.content[0].text, 'confirmed: yes');
      const summary = await client.callTool({
        name: `${old.slug}__summarize`,
        arguments: { text: 'a long text' },
      });
      assert.equal(summary.content[0].text, 'summary: short');
      assert.ok(asked.includes('Really deploy?'), JSON.stringify(asked));
      assert.ok(asked.includes('Really merge?'), JSON.stringify(asked));
      assert.ok(asked.includes('Summarize: a long text'), JSON.stringify(asked));
      await client.close();

      // A client that did not declare elicitation gets the request declined for it.
      const plain = await sdkClient(caller.key, '/mcp');
      const declined = await plain.callTool({
        name: `${old.slug}__confirm`,
        arguments: { action: 'x' },
      });
      assert.equal(declined.content[0].text, 'not confirmed (decline)');
      await plain.close();
    },
  );

  await scenario(
    '38.3 a 2026-07-28 client resumes a held call with inputResponses; the sealed state is bound to its key',
    async () => {
      const { old, modern, caller, other } = await prepared();
      const accept = { action: 'accept', content: { ok: true } };
      const client = modernClient(caller.key, { elicitation: { form: {} } });
      const call = { name: `${old.slug}__confirm`, arguments: { action: 'ship' } };
      const first = await client.send('tools/call', call);
      assert.equal(first.body.result.resultType, 'input_required', first.text);
      const [inputKey, inputRequest] = Object.entries(first.body.result.inputRequests)[0];
      assert.equal(inputRequest.method, 'elicitation/create');
      assert.equal(inputRequest.params.message, 'Really ship?');
      const state = first.body.result.requestState;
      const stolen = await modernClient(other.key, { elicitation: { form: {} } }).send(
        'tools/call',
        { ...call, inputResponses: { [inputKey]: accept }, requestState: state },
      );
      assert.equal(stolen.body.error?.code, -32602, stolen.text);
      const done = await client.send('tools/call', {
        ...call,
        inputResponses: { [inputKey]: accept },
        requestState: state,
      });
      assert.equal(done.body.result.resultType, 'complete', done.text);
      assert.equal(done.body.result.content[0].text, 'confirmed: yes');

      // Modern client, modern server: the server's own input request passes through.
      const merge = { name: `${modern.slug}__confirm`, arguments: { action: 'merge' } };
      const asked = await client.send('tools/call', merge);
      assert.equal(asked.body.result.resultType, 'input_required', asked.text);
      const [answerKey] = Object.keys(asked.body.result.inputRequests);
      const finished = await client.send('tools/call', {
        ...merge,
        inputResponses: { [answerKey]: accept },
        requestState: asked.body.result.requestState,
      });
      assert.equal(finished.body.result.content[0].text, 'confirmed: yes', finished.text);
      // A modern client that did not declare elicitation is told what it lacks.
      const lacking = await modernClient(caller.key).send('tools/call', merge);
      assert.equal(lacking.status, 400, lacking.text);
      assert.equal(lacking.body.error.code, -32021);
    },
  );
}
