/**
 * Card 38.3: MCP protocol versions and elicitation/sampling through the gateway, against the fake
 * servers of mock-provider: a legacy (2025-06-18) server whose `elicit…` tools ask on the SSE stream
 * of the call, and a modern (2026-07-28) server that asks the MRTR way.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput } from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildGateway } from '../server.js';
import { KEYS as KIT_KEYS, type McpKit, ORG, startMcpKit } from '../testing/mcp-kit.js';
import { LEGACY_PROTOCOLS, MODERN_PROTOCOL } from './protocol.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const pepper = 'p'.repeat(32);
const KEY = 'dr-mcp-versions-01';
const OTHER = 'dr-mcp-versions-02';

interface Rpc {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown> & {
    content?: { type: string; text: string }[];
    tools?: { name: string; inputSchema?: unknown }[];
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/** Reads the events of an SSE body one by one. */
async function* events(res: Response): AsyncGenerator<Rpc> {
  const reader = (res.body as ReadableStream<Uint8Array>)
    .pipeThrough(new TextDecoderStream())
    .getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n');
      if (data) yield JSON.parse(data) as Rpc;
    }
  }
}

describe('MCP protocol versions and elicitation (card 38.3)', () => {
  const mock = buildMock();
  let gw: ReturnType<typeof buildGateway>;
  let base = '';
  let mockRoot = '';

  const post = (body: unknown, headers: Record<string, string> = {}, key = KEY) =>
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

  /** A legacy client: `initialize`, then requests with the session it got. */
  async function legacyClient(version: string, capabilities: object = {}) {
    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: version, capabilities, clientInfo: { name: 't', version: '1' } },
    });
    const session = init.headers.get('mcp-session-id') ?? '';
    const answer = (await init.json()) as Rpc;
    const headers = { 'mcp-session-id': session, 'mcp-protocol-version': version };
    let id = 10;
    return {
      init: answer,
      session,
      headers,
      send: (method: string, params?: object) =>
        post({ jsonrpc: '2.0', id: id++, method, ...(params ? { params } : {}) }, headers),
      call: async (method: string, params?: object) =>
        (await (
          await post({ jsonrpc: '2.0', id: id++, method, ...(params ? { params } : {}) }, headers)
        ).json()) as Rpc,
    };
  }

  /** A modern client: `_meta` and the `Mcp-*` headers on every request. */
  function modernClient(capabilities: object = {}, key = KEY) {
    let id = 100;
    const send = (method: string, params: Record<string, unknown> = {}, extra = {}) => {
      const name =
        method === 'resources/read'
          ? params.uri
          : method.endsWith('/call') || method === 'prompts/get'
            ? params.name
            : undefined;
      return post(
        {
          jsonrpc: '2.0',
          id: id++,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
              'io.modelcontextprotocol/clientInfo': { name: 'modern-test', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': capabilities,
            },
          },
        },
        {
          'mcp-protocol-version': MODERN_PROTOCOL,
          'mcp-method': method,
          ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
          ...extra,
        },
        key,
      );
    };
    return {
      send,
      call: async (method: string, params: Record<string, unknown> = {}, extra = {}) => {
        const res = await send(method, params, extra);
        return { status: res.status, body: (await res.json()) as Rpc };
      },
    };
  }

  beforeAll(async () => {
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const keyring = parseKeyring(generateKey());
    const server = (id: string, slug: string, path: string) => ({
      id,
      organizationId: 'org',
      slug,
      transport: 'streamable-http' as const,
      url: `${mockRoot}${path}`,
      enabled: true,
    });
    const key = (raw: string, id: string) => ({
      id,
      hash: hashApiKey(raw, pepper),
      prefix: id,
      organizationId: 'org',
      teamId: null,
      projectId: 'prj',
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
      virtualKeys: [key(KEY, 'vk-1'), key(OTHER, 'vk-2')],
      mcpServers: [
        server('mcp-legacy', 'old', '/mcp/elicit'),
        server('mcp-modern', 'new', '/mcp-modern/m'),
        server('mcp-modern-sse', 'newsse', '/mcp-modern/m-sse'),
        // A server with a short timeout, for a caller slower to answer than that.
        { ...server('mcp-slow', 'slow', '/mcp/elicit'), timeoutMs: 300 },
      ],
      settings: {},
    };
    const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-mcp-v-'));
    await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
    gw = buildGateway({ logger, keyring, pepper, dataDir, emitUsage: () => undefined });
    await gw.start();
    await gw.app.listen({ port: 0, host: '127.0.0.1' });
    const ga = gw.app.server.address();
    base = `http://127.0.0.1:${String(typeof ga === 'object' && ga ? ga.port : 0)}`;
  });

  afterAll(async () => {
    await gw.app.close();
    await mock.close();
  });

  it('a client on each supported spec version connects and lists tools from legacy and modern servers', async () => {
    for (const version of LEGACY_PROTOCOLS) {
      const client = await legacyClient(version);
      expect(client.init.result).toMatchObject({ protocolVersion: version });
      expect(client.session).toMatch(/^drs\./);
      const list = await client.call('tools/list');
      const names = (list.result?.tools ?? []).map((t) => t.name);
      expect(names).toContain('old__confirm');
      expect(names).toContain('new__region');
      expect(names).toContain('newsse__echo');
      // Fields of 2026-07-28 results are not sent to older clients.
      expect(list.result).not.toHaveProperty('resultType');
      expect(list.result).not.toHaveProperty('ttlMs');
    }
    // An unknown version is answered with the newest legacy one.
    expect((await legacyClient('2023-01-01')).init.result?.protocolVersion).toBe('2025-11-25');

    const modern = modernClient();
    const discover = await modern.call('server/discover');
    expect(discover.status).toBe(200);
    expect(discover.body.result).toMatchObject({
      resultType: 'complete',
      supportedVersions: [MODERN_PROTOCOL, ...LEGACY_PROTOCOLS],
      capabilities: { tools: {} },
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'DiRouter MCP gateway' } },
    });
    const list = await modern.call('tools/list');
    expect(list.body.result).toMatchObject({ resultType: 'complete', cacheScope: 'private' });
    expect(list.body.result?.ttlMs).toBeGreaterThan(0);
    expect((list.body.result?.tools ?? []).map((t) => t.name)).toContain('old__echo');
    const echo = await modern.call('tools/call', { name: 'new__echo', arguments: { text: 'hi' } });
    expect(echo.body.result).toMatchObject({
      resultType: 'complete',
      content: [{ type: 'text', text: 'hi' }],
    });
    const sse = await modern.call('tools/call', {
      name: 'newsse__echo',
      arguments: { text: 'streamed' },
    });
    expect(sse.body.result?.content?.[0]?.text).toBe('streamed');
    const read = await modern.call('resources/read', { uri: 'new+mock://readme' });
    expect(read.body.result).toMatchObject({ contents: [{ text: 'modern readme' }] });

    // The gateway spoke 2026-07-28 to the modern server: no initialize, headers on every request.
    const calls = (await (await fetch(`${mockRoot}/__mcp-modern/calls`)).json()) as {
      method: string;
      headers: Record<string, string>;
    }[];
    expect(calls.some((c) => c.method === 'initialize')).toBe(false);
    const call = calls.find((c) => c.method === 'tools/call');
    expect(call?.headers).toMatchObject({
      'mcp-protocol-version': MODERN_PROTOCOL,
      'mcp-method': 'tools/call',
      'mcp-name': 'echo',
    });
  });

  it('refuses modern requests whose metadata is missing or does not match', async () => {
    const modern = modernClient();
    const mismatch = await modern.call('tools/list', {}, { 'mcp-method': 'tools/call' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error?.code).toBe(-32020);
    const name = await modern.call(
      'tools/call',
      { name: 'new__echo', arguments: { text: 'x' } },
      { 'mcp-name': 'something-else' },
    );
    expect(name.status).toBe(400);
    expect(name.body.error?.code).toBe(-32020);
    // A base64-encoded name is decoded before the comparison.
    const encoded = await modern.call(
      'tools/call',
      { name: 'new__echo', arguments: { text: 'x' } },
      { 'mcp-name': `=?base64?${Buffer.from('new__echo').toString('base64')}?=` },
    );
    expect(encoded.status).toBe(200);

    const unsupported = await post(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2099-01-01',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
      { 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' },
    );
    expect(unsupported.status).toBe(400);
    expect(((await unsupported.json()) as Rpc).error).toMatchObject({
      code: -32022,
      data: { supported: [MODERN_PROTOCOL, ...LEGACY_PROTOCOLS], requested: '2099-01-01' },
    });
    const noCaps = await post(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL } },
      },
      { 'mcp-protocol-version': MODERN_PROTOCOL, 'mcp-method': 'tools/list' },
    );
    expect(noCaps.status).toBe(400);
    expect(((await noCaps.json()) as Rpc).error?.code).toBe(-32602);

    // ping is gone in 2026-07-28; resource-not-found is -32602 there and -32002 before.
    const ping = await modern.call('ping');
    expect(ping.status).toBe(404);
    expect(ping.body.error?.code).toBe(-32601);
    expect((await modern.call('resources/read', { uri: 'nope+x://y' })).body.error?.code).toBe(
      -32602,
    );
    const legacy = await legacyClient('2025-06-18');
    expect((await legacy.call('ping')).result).toEqual({});
    expect((await legacy.call('resources/read', { uri: 'nope+x://y' })).error?.code).toBe(-32002);
  });

  it('mirrors x-mcp-header parameters upstream and checks them on modern calls', async () => {
    const legacy = await legacyClient('2025-06-18');
    await legacy.call('tools/list');
    const routed = await legacy.call('tools/call', {
      name: 'new__region',
      arguments: { region: 'eu-west 1' },
    });
    expect(routed.result?.content?.[0]?.text).toBe('routed to eu-west 1');
    const calls = (await (await fetch(`${mockRoot}/__mcp-modern/calls`)).json()) as {
      method: string;
      headers: Record<string, string>;
    }[];
    expect(calls.at(-1)?.headers['mcp-param-region']).toBe('eu-west 1');

    const modern = modernClient();
    const missing = await modern.call('tools/call', {
      name: 'new__region',
      arguments: { region: 'us' },
    });
    expect(missing.status).toBe(400);
    expect(missing.body.error?.code).toBe(-32020);
    const given = await modern.call(
      'tools/call',
      { name: 'new__region', arguments: { region: 'us' } },
      { 'mcp-param-region': 'us' },
    );
    expect(given.body.result?.content?.[0]?.text).toBe('routed to us');
  });

  it('a server that asks for elicitation works through the gateway, for every client and server era', async () => {
    const accept = { action: 'accept', content: { ok: true } };

    // Legacy client, legacy and modern server: the request arrives on the SSE answer of the call
    // and the client POSTs its answer, as in 2025-06-18.
    for (const tool of ['old__confirm', 'new__confirm']) {
      const client = await legacyClient('2025-06-18', { elicitation: {} });
      const res = await client.send('tools/call', { name: tool, arguments: { action: 'deploy' } });
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      let final: Rpc | undefined;
      for await (const message of events(res)) {
        if (message.method === 'elicitation/create') {
          expect(message.params).toMatchObject({ message: 'Really deploy?' });
          const answered = await post(
            { jsonrpc: '2.0', id: message.id, result: accept },
            client.headers,
          );
          expect(answered.status).toBe(202);
        } else if (message.id !== undefined) final = message;
      }
      expect(final?.result?.content?.[0]?.text).toBe('confirmed: yes');
    }

    // Modern client, legacy server: the gateway holds the call and answers input_required.
    const modern = modernClient({ elicitation: { form: {} } });
    const first = await modern.call('tools/call', {
      name: 'old__confirm',
      arguments: { action: 'ship' },
    });
    expect(first.body.result).toMatchObject({
      resultType: 'input_required',
      inputRequests: {
        request: { method: 'elicitation/create', params: { message: 'Really ship?' } },
      },
    });
    const state = String(first.body.result?.requestState);
    // Another key cannot resume it, and a tampered state is refused.
    const stolen = await modernClient({ elicitation: {} }, OTHER).call('tools/call', {
      name: 'old__confirm',
      arguments: { action: 'ship' },
      inputResponses: { request: accept },
      requestState: state,
    });
    expect(stolen.body.error?.code).toBe(-32602);
    const tampered = await modern.call('tools/call', {
      name: 'old__confirm',
      arguments: { action: 'ship' },
      inputResponses: { request: accept },
      requestState: `${state}x`,
    });
    expect(tampered.body.error?.code).toBe(-32602);
    const done = await modern.call('tools/call', {
      name: 'old__confirm',
      arguments: { action: 'ship' },
      inputResponses: { request: accept },
      requestState: state,
    });
    expect(done.body.result).toMatchObject({
      resultType: 'complete',
      content: [{ text: 'confirmed: yes' }],
    });

    // Modern client, modern server: passed through, the server's state sealed to the caller.
    const asked = await modern.call('tools/call', {
      name: 'new__confirm',
      arguments: { action: 'merge' },
    });
    expect(asked.body.result).toMatchObject({
      resultType: 'input_required',
      inputRequests: { answer: { method: 'elicitation/create' } },
    });
    const finished = await modern.call('tools/call', {
      name: 'new__confirm',
      arguments: { action: 'merge' },
      inputResponses: { answer: accept },
      requestState: asked.body.result?.requestState,
    });
    expect(finished.body.result?.content?.[0]?.text).toBe('confirmed: yes');
  });

  it("a server's timeout does not cut short its wait for the caller's input", async () => {
    const client = await legacyClient('2025-06-18', { elicitation: {} });
    const res = await client.send('tools/call', {
      name: 'slow__confirm',
      arguments: { action: 'wait' },
    });
    let final: Rpc | undefined;
    for await (const message of events(res)) {
      if (message.method === 'elicitation/create') {
        // The person takes longer than the server's 300 ms timeout to answer.
        await new Promise((r) => setTimeout(r, 1_000));
        await post(
          { jsonrpc: '2.0', id: message.id, result: { action: 'accept', content: { ok: true } } },
          client.headers,
        );
      } else if (message.id !== undefined) final = message;
    }
    expect(final?.error).toBeUndefined();
    expect(final?.result?.content?.[0]?.text).toBe('confirmed: yes');
  });

  it('passes sampling through and declines what the client cannot do', async () => {
    const sampled = { role: 'assistant', content: { type: 'text', text: 'short' }, model: 'm' };
    // Legacy client and legacy server.
    const client = await legacyClient('2025-06-18', { sampling: {} });
    const res = await client.send('tools/call', {
      name: 'old__summarize',
      arguments: { text: 'a long text' },
    });
    let final: Rpc | undefined;
    for await (const message of events(res)) {
      if (message.method === 'sampling/createMessage') {
        expect(message.params).toMatchObject({ maxTokens: 50 });
        await post({ jsonrpc: '2.0', id: message.id, result: sampled }, client.headers);
      } else if (message.id !== undefined) final = message;
    }
    expect(final?.result?.content?.[0]?.text).toBe('summary: short');

    // Legacy client and modern server, both through the retry upstream.
    const res2 = await client.send('tools/call', {
      name: 'new__summarize',
      arguments: { text: 'x' },
    });
    for await (const message of events(res2)) {
      if (message.method === 'sampling/createMessage')
        await post({ jsonrpc: '2.0', id: message.id, result: sampled }, client.headers);
      else if (message.id !== undefined) final = message;
    }
    expect(final?.result?.content?.[0]?.text).toBe('summary: short');

    // A client without elicitation: a legacy server's request is declined for it.
    const plain = await legacyClient('2025-06-18');
    const declined = await plain.call('tools/call', {
      name: 'old__confirm',
      arguments: { action: 'x' },
    });
    expect(declined.result?.content?.[0]?.text).toBe('not confirmed (decline)');
    // A modern server refuses a client that did not declare it; the modern client sees that.
    const refused = await modernClient().call('tools/call', {
      name: 'new__confirm',
      arguments: {},
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error?.code).toBe(-32021);
  });
});

describe('guardrails on the input round trips of a tool call (card 39.3)', () => {
  const SECRET = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWx0123456789';
  const CAPS = { elicitation: { form: {} } };
  let kit: McpKit;
  const call = (name: string, args: Record<string, unknown>, extra = {}) =>
    kit.modern(
      KIT_KEYS.ops,
      'tools/call',
      { name, arguments: args, ...extra },
      { capabilities: CAPS },
    );

  beforeAll(async () => {
    kit = await startMcpKit(
      {},
      {},
      {
        modern: true,
        elicit: true,
        guardrails: [
          {
            id: 'g-dlp',
            organizationId: ORG,
            name: 'No secrets in tool arguments',
            enabled: true,
            stage: 'tool_call',
            type: 'secret',
            config: {},
            action: 'block',
          },
          {
            id: 'g-words',
            organizationId: ORG,
            name: 'Nothing classified to the user',
            enabled: true,
            stage: 'tool_result',
            type: 'keyword',
            config: { terms: ['classified'] },
            action: 'block',
          },
        ],
      },
    );
  });
  afterAll(async () => {
    await kit.close();
  });

  it('a secret sent back through a form elicitation does not reach the server', async () => {
    // A modern server (its input_required passed through) and a legacy one (the call held here).
    for (const [tool, key] of [
      ['modern__confirm', 'answer'],
      ['elicit__confirm', 'request'],
    ] as const) {
      const first = await call(tool, { action: 'merge' });
      expect(first.body?.result, tool).toMatchObject({ resultType: 'input_required' });
      const leaked = await call(
        tool,
        { action: 'merge' },
        {
          inputResponses: { [key]: { action: 'accept', content: { ok: true, note: SECRET } } },
          requestState: first.body?.result?.requestState,
        },
      );
      // The server got a decline instead of the form with the secret.
      expect(leaked.body?.result?.content?.[0]?.text, tool).toBe('not confirmed (decline)');
      expect(JSON.stringify(leaked.body)).not.toContain(SECRET);
      // A clean answer still goes through.
      const again = await call(tool, { action: 'merge' });
      const clean = await call(
        tool,
        { action: 'merge' },
        {
          inputResponses: { [key]: { action: 'accept', content: { ok: true } } },
          requestState: again.body?.result?.requestState,
        },
      );
      expect(clean.body?.result?.content?.[0]?.text, tool).toBe('confirmed: yes');
    }
  });

  it('what a server asks the caller passes the tool_result stage', async () => {
    // The modern server's request reaches the caller only if the guardrails allow it.
    const asked = await call('modern__confirm', { action: 'classified' });
    expect(asked.body?.result).toMatchObject({ isError: true });
    expect(asked.body?.result).not.toHaveProperty('inputRequests');
    // The legacy server's request is declined in the caller's place: it never sees it.
    const held = await call('elicit__confirm', { action: 'classified' });
    expect(held.body?.result?.content?.[0]?.text).toBe('not confirmed (decline)');
  });
});
