/**
 * Card 38.3 with two gateway replicas sharing Valkey: the retry of a held call, and a legacy
 * client's answer to a relayed elicitation, may reach the replica that does not hold the call.
 * Runs with INTEGRATION_VALKEY_URL.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput } from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildGateway } from '../server.js';
import { MODERN_PROTOCOL } from './protocol.js';

const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const logger = createLogger({ service: 'test', level: 'silent' });
const pepper = 'p'.repeat(32);
const KEY = 'dr-mcp-relay-0001';

interface Rpc {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown> & { content?: { text: string }[] };
  error?: { code: number; message: string };
}

describe.skipIf(!VALKEY_URL)('MCP elicitation across gateway replicas (card 38.3)', () => {
  const mock = buildMock();
  const gateways: ReturnType<typeof buildGateway>[] = [];
  const bases: string[] = [];
  const connections: Redis[] = [];

  const post = (base: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEY}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    });

  const modern = async (base: string, params: Record<string, unknown>) => {
    const res = await post(
      base,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
          },
        },
      },
      {
        'mcp-protocol-version': MODERN_PROTOCOL,
        'mcp-method': 'tools/call',
        'mcp-name': String(params.name),
      },
    );
    return (await res.json()) as Rpc;
  };

  beforeAll(async () => {
    await mock.listen({ port: 0, host: '127.0.0.1' });
    const ma = mock.server.address();
    const mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
    const keyring = parseKeyring(generateKey());
    const snapshot: ConfigSnapshotInput = {
      schemaVersion: 1,
      version: 1,
      generatedAt: new Date().toISOString(),
      providers: [],
      models: [],
      combos: [],
      aliases: [],
      virtualKeys: [
        {
          id: 'vk-relay',
          hash: hashApiKey(KEY, pepper),
          prefix: 'vk',
          organizationId: 'org',
          teamId: null,
          projectId: 'prj',
          enabled: true,
          expiresAt: null,
          mcpTools: [],
        },
      ],
      mcpServers: [
        {
          id: 'mcp-elicit',
          organizationId: 'org',
          slug: 'old',
          transport: 'streamable-http',
          url: `${mockRoot}/mcp/elicit-relay`,
          enabled: true,
        },
      ],
      settings: {},
    };
    for (const name of ['replica-a', 'replica-b']) {
      const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-mcp-relay-'));
      await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
      const redis = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: 1 });
      connections.push(redis);
      const gw = buildGateway({
        logger,
        keyring,
        pepper,
        dataDir,
        instance: name,
        stateRedis: redis,
        emitUsage: () => undefined,
      });
      await gw.start();
      await gw.app.listen({ port: 0, host: '127.0.0.1' });
      const address = gw.app.server.address();
      bases.push(
        `http://127.0.0.1:${String(typeof address === 'object' && address ? address.port : 0)}`,
      );
      gateways.push(gw);
    }
  });

  afterAll(async () => {
    for (const gw of gateways) await gw.app.close();
    for (const redis of connections) redis.disconnect();
    await mock.close();
  });

  it('resumes a held call from the retry that reached the other replica', async () => {
    const [a = '', b = ''] = bases;
    const params = { name: 'old__confirm', arguments: { action: 'roll out' } };
    // Both replicas subscribe on start; wait until the one holding the call can be reached.
    const deadline = Date.now() + 10_000;
    let result: Rpc | undefined;
    while (Date.now() < deadline) {
      const first = await modern(a, params);
      expect(first.result?.resultType).toBe('input_required');
      result = await modern(b, {
        ...params,
        inputResponses: { request: { action: 'accept', content: { ok: true } } },
        requestState: first.result?.requestState,
      });
      if (result.result) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(result?.result).toMatchObject({ content: [{ text: 'confirmed: yes' }] });
  });

  it("delivers a legacy client's answer POSTed to the other replica", async () => {
    const [a = '', b = ''] = bases;
    const init = await post(a, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} } },
    });
    const headers = {
      'mcp-session-id': init.headers.get('mcp-session-id') ?? '',
      'mcp-protocol-version': '2025-06-18',
    };
    const res = await post(
      a,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'old__confirm', arguments: { action: 'merge' } },
      },
      headers,
    );
    const reader = (res.body as ReadableStream<Uint8Array>)
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let buffer = '';
    let final: Rpc | undefined;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const data = buffer
          .slice(0, end)
          .split('\n')
          .find((l) => l.startsWith('data:'));
        buffer = buffer.slice(end + 2);
        const message = JSON.parse(data?.slice(5) ?? '{}') as Rpc;
        if (message.method === 'elicitation/create')
          expect(
            (
              await post(
                b,
                { jsonrpc: '2.0', id: message.id, result: { action: 'decline' } },
                headers,
              )
            ).status,
          ).toBe(202);
        else if (message.id === 2) final = message;
      }
    }
    expect(final?.result).toMatchObject({ content: [{ text: 'not confirmed (decline)' }] });
  });
});
