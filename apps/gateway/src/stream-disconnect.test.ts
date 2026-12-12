/**
 * A streaming client that goes away after the first byte:
 * - a client that stopped reading (full socket buffer) and then closes its connection does not
 *   leave the request hanging on a 'drain' that never comes: the request ends, its usage event is
 *   written and the key's concurrency slot is free again;
 * - the cut stream is billed for what it consumed (input plus the output streamed so far,
 *   estimated), never at zero; a failure before the first byte stays free.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput, UsageEvent } from '@dirouter/contracts';
import { buildServer as buildMock } from '@dirouter/mock-provider/server';
import { createLogger, encrypt, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildGateway } from './server.js';

const keyring = parseKeyring(generateKey());
const pepper = 'p'.repeat(32);
const KEY = 'dr-stream-cut-key-0001';
const ONE_AT_A_TIME = 'dr-stream-cut-key-0002';
const mock = buildMock();
const usage: UsageEvent[] = [];
let gw: ReturnType<typeof buildGateway>;
let base = '';
let port = 0;

/** An OpenAI-compatible upstream that streams large chunks for as long as it is read. */
let firehose: Server;
const firehoseState = { sent: 0, open: 0 };
const BIG = 'lorem ipsum '.repeat(5_000);
function pour(res: ServerResponse) {
  firehoseState.open += 1;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = `data: ${JSON.stringify({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'firehose',
    choices: [{ index: 0, delta: { content: BIG }, finish_reason: null }],
  })}\n\n`;
  let stopped = false;
  res.once('close', () => {
    stopped = true;
    firehoseState.open -= 1;
  });
  const more = () => {
    while (!stopped) {
      firehoseState.sent += chunk.length;
      if (!res.write(chunk)) {
        res.once('drain', more);
        return;
      }
    }
  };
  more();
}

const vk = (id: string, raw: string, maxConcurrency?: number) => ({
  id,
  hash: hashApiKey(raw, pepper),
  prefix: raw.slice(0, 8),
  organizationId: 'org',
  teamId: null,
  projectId: 'prj',
  enabled: true,
  expiresAt: null,
  ...(maxConcurrency ? { rateLimit: { maxConcurrency } } : {}),
});

beforeAll(async () => {
  firehose = createServer((req, res) => {
    req.resume();
    req.once('end', () => {
      pour(res);
    });
  });
  await new Promise<void>((resolve) => firehose.listen(0, '127.0.0.1', resolve));
  const fa = firehose.address();
  const firehoseRoot = `http://127.0.0.1:${String(typeof fa === 'object' && fa ? fa.port : 0)}`;
  await mock.listen({ port: 0, host: '127.0.0.1' });
  const ma = mock.server.address();
  const mockRoot = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
  const provider = (id: string, baseUrl: string, secret: string) => ({
    id,
    organizationId: 'org',
    slug: id,
    type: 'openai-compatible' as const,
    name: id,
    baseUrl,
    enabled: true,
    options: {},
    credentials: [
      { id: `${id}-k`, name: id, secret: encrypt(keyring, secret, `${id}-k`), enabled: true },
    ],
  });
  const model = (id: string, providerId: string) => ({
    id,
    organizationId: 'org',
    slug: id,
    providerId,
    upstreamModel: 'mock-small',
    enabled: true,
    pricing: { inputPerMTok: '1.00', outputPerMTok: '2.00' },
    capabilities: {},
  });
  const snapshot: ConfigSnapshotInput = {
    schemaVersion: 1,
    version: 1,
    generatedAt: new Date().toISOString(),
    providers: [
      provider('firehose', `${firehoseRoot}/v1`, 'sk-firehose'),
      provider('slow', `${mockRoot}/v1`, 'mock:chunks=60,chunk_delay=25'),
      provider('down', `${mockRoot}/v1`, 'mock:status=503'),
    ],
    models: [model('firehose-m', 'firehose'), model('slow-m', 'slow'), model('down-m', 'down')],
    combos: [],
    aliases: [],
    virtualKeys: [vk('vk', KEY), vk('vk-one', ONE_AT_A_TIME, 1)],
    settings: {},
  };
  const dataDir = await mkdtemp(join(tmpdir(), 'dirouter-stream-cut-'));
  await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snapshot));
  gw = buildGateway({
    logger: createLogger({
      service: 'test',
      level: (process.env.LOG_LEVEL ?? 'silent') as 'silent',
    }),
    keyring,
    pepper,
    dataDir,
    emitUsage: (event) => usage.push(event),
  });
  await gw.start();
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const ga = gw.app.server.address();
  port = typeof ga === 'object' && ga ? ga.port : 0;
  base = `http://127.0.0.1:${String(port)}`;
});

afterAll(async () => {
  await gw.app.close();
  await mock.close();
  firehose.closeAllConnections();
  await new Promise<void>((resolve) => {
    firehose.close(() => {
      resolve();
    });
  });
});

beforeEach(() => {
  usage.length = 0;
});

const until = async (check: () => boolean, timeoutMs: number) => {
  const end = Date.now() + timeoutMs;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return check();
};

const chat = (model: string, key: string, signal?: AbortSignal) =>
  fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });

describe('a streaming client that stops reading and then disconnects', () => {
  it('ends the request: its slot is released and its usage is recorded and billed', async () => {
    const body = JSON.stringify({
      model: 'firehose-m',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const socket = connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    // The client never reads: once the socket buffers are full the gateway's writes back up.
    socket.pause();
    socket.write(
      `POST /v1/chat/completions HTTP/1.1\r\nhost: 127.0.0.1\r\n` +
        `authorization: Bearer ${ONE_AT_A_TIME}\r\ncontent-type: application/json\r\n` +
        `content-length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`,
    );
    // Wait until the upstream stalls: the gateway stopped reading it, blocked on the client.
    let last = -1;
    const stalled = await until(() => {
      const stuck = firehoseState.sent > 0 && firehoseState.sent === last;
      last = firehoseState.sent;
      return stuck;
    }, 10_000);
    expect(stalled).toBe(true);
    expect(usage).toHaveLength(0);
    // The key's only slot is taken by the stalled stream.
    const busy = await chat('slow-m', ONE_AT_A_TIME);
    expect(busy.status).toBe(429);
    await busy.body?.cancel();

    socket.destroy();
    // The request ends instead of waiting for a 'drain' that never comes.
    expect(await until(() => usage.some((e) => e.requestedModel === 'firehose-m'), 5_000)).toBe(
      true,
    );
    const event = usage.find((e) => e.requestedModel === 'firehose-m');
    expect(event?.status).toBe('error');
    expect(event?.usageEstimated).toBe(true);
    expect(event?.usage.outputTokens).toBeGreaterThan(0);
    expect(Number(event?.chargeUsd)).toBeGreaterThan(0);
    // The upstream call was aborted too.
    expect(await until(() => firehoseState.open === 0, 5_000)).toBe(true);
    // And the key's slot is free again.
    const next = await chat('slow-m', ONE_AT_A_TIME);
    expect(next.status).toBe(200);
    await next.text();
  }, 30_000);
});

describe('billing of a stream cut after its first byte', () => {
  it('a client that aborts mid-stream is charged the input and the output streamed so far', async () => {
    const ac = new AbortController();
    const res = await chat('slow-m', KEY, ac.signal);
    expect(res.status).toBe(200);
    if (!res.body) throw new Error('no body');
    const reader = res.body.getReader();
    let text = '';
    // Some text reached the client before it goes away.
    while (!/"content":"[^"]+"/.test(text)) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += Buffer.from(chunk.value).toString('utf8');
    }
    ac.abort();
    await reader.cancel().catch(() => undefined);
    expect(await until(() => usage.length > 0, 5_000)).toBe(true);
    const event = usage[0];
    expect(event?.status).toBe('error');
    expect(event?.usageEstimated).toBe(true);
    expect(event?.usage.inputTokens).toBeGreaterThan(0);
    expect(event?.usage.outputTokens).toBeGreaterThan(0);
    expect(Number(event?.costUsd)).toBeGreaterThan(0);
    expect(Number(event?.chargeUsd)).toBeGreaterThan(0);
  });

  it('a stream that fails before its first byte is not charged', async () => {
    const res = await chat('down-m', KEY);
    expect(res.status).toBeGreaterThanOrEqual(500);
    await res.text();
    expect(await until(() => usage.length > 0, 5_000)).toBe(true);
    expect(usage[0]?.status).toBe('error');
    expect(usage[0]?.chargeUsd).toBe('0.00000000');
  });
});
