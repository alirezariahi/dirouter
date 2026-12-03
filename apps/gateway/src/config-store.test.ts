/** Snapshot acceptance rules in the gateway (card 4.2). */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput } from '@dirouter/contracts';
import { HealthRegistry } from '@dirouter/routing';
import { createLogger, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { authenticate } from './auth.js';
import { ConfigStore } from './config-store.js';

const snap = (version: number, checksum = 'a'.repeat(64)): ConfigSnapshotInput => ({
  schemaVersion: 1,
  version,
  generatedAt: new Date().toISOString(),
  checksum,
  providers: [],
  models: [],
  combos: [],
  aliases: [],
  virtualKeys: [],
  settings: {},
});

async function store(extra: { dataDir?: string; controlApiUrl?: string } = {}) {
  return new ConfigStore({
    dataDir: extra.dataDir ?? (await mkdtemp(join(tmpdir(), 'cfg-'))),
    ...(extra.controlApiUrl
      ? { controlApiUrl: extra.controlApiUrl, internalToken: 't'.repeat(32) }
      : {}),
    keyring: parseKeyring(generateKey()),
    health: new HealthRegistry(),
    logger: createLogger({ service: 'test', level: 'silent' }),
  });
}

describe('snapshot acceptance', () => {
  it('a disk snapshot only replaces an older one', async () => {
    const s = await store();
    expect(s.apply(snap(10), 'disk')).toBe(true);
    expect(s.apply(snap(9), 'disk')).toBe(false);
    expect(s.apply(snap(11), 'disk')).toBe(true);
  });

  it('the control plane is authoritative, even with a lower version than a dev snapshot', async () => {
    const s = await store();
    s.apply(snap(1_794_000_000), 'disk');
    expect(s.apply(snap(3, 'b'.repeat(64)), 'control-api')).toBe(true);
    expect(s.current?.version).toBe(3);
    // The same version and checksum are not applied again.
    expect(s.apply(snap(3, 'b'.repeat(64)), 'control-api')).toBe(false);
  });

  it('an invalid snapshot never replaces the current one', async () => {
    const s = await store();
    s.apply(snap(5), 'control-api');
    expect(s.apply({ ...snap(6), providers: 'broken' }, 'control-api')).toBe(false);
    expect(s.current?.version).toBe(5);
  });
});

describe('maximum config age (ADR 0006)', () => {
  const PEPPER = 'p'.repeat(32);
  const RAW = 'dr-max-age-key-000001';
  const withKey = (version: number, maxConfigAgeSeconds?: number): ConfigSnapshotInput => ({
    ...snap(version),
    virtualKeys: [
      {
        id: 'vk',
        hash: hashApiKey(RAW, PEPPER),
        prefix: 'vk',
        organizationId: 'org',
        teamId: null,
        projectId: 'prj',
        enabled: true,
        expiresAt: null,
        allowedModels: [],
        ipAllowlist: [],
        budgets: [],
        mcpTools: [],
      },
    ],
    settings: maxConfigAgeSeconds === undefined ? {} : { maxConfigAgeSeconds },
  });

  it('a gateway control-api stopped confirming refuses keys once the bound has passed', async () => {
    let status = 200;
    const server = createServer((_req, res) => {
      if (status === 304) {
        res.writeHead(304).end();
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json', etag: '"v1"' });
      res.end(status === 200 ? JSON.stringify(withKey(1, 60)) : '{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const s = await store({ controlApiUrl: `http://127.0.0.1:${String(port)}` });
      // From disk only: never confirmed, so with a bound set nothing is trusted yet.
      s.apply(withKey(1, 60), 'disk');
      expect(s.current?.ageSeconds()).toBe(Infinity);
      expect(() => authenticate(s.current!, RAW, PEPPER, '10.0.0.1')).toThrow(/control plane/);

      await s.sync();
      const confirmed = Date.now();
      expect(authenticate(s.current!, RAW, PEPPER, '10.0.0.1', confirmed).id).toBe('vk');
      // 61 seconds without a confirmation: refused with 503.
      try {
        authenticate(s.current!, RAW, PEPPER, '10.0.0.1', confirmed + 61_000);
        expect.unreachable();
      } catch (error) {
        expect(error).toMatchObject({ code: 'service_unavailable', status: 503 });
      }
      // A 304 confirms the same snapshot again; a failing control-api does not.
      status = 304;
      await s.sync();
      expect(s.current!.ageSeconds()).toBeLessThan(1);
      status = 500;
      const before = s.current!.confirmedAt;
      await s.sync();
      expect(s.current!.confirmedAt).toBe(before);
    } finally {
      server.close();
    }
  });

  it('without the setting, or for a standalone gateway, the last snapshot is always served', async () => {
    const managed = await store({ controlApiUrl: 'http://127.0.0.1:1' });
    managed.apply(withKey(1), 'disk');
    expect(authenticate(managed.current!, RAW, PEPPER, '10.0.0.1').id).toBe('vk');
    const standalone = await store();
    standalone.apply(withKey(1, 60), 'disk');
    expect(standalone.current?.ageSeconds()).toBeUndefined();
    expect(authenticate(standalone.current!, RAW, PEPPER, '10.0.0.1').id).toBe('vk');
  });
});

/**
 * A fake control-api snapshot route with ETag handling. The snapshot is read when the request
 * arrives; `delay` (per call, 0-based) holds its response.
 */
function controlApi(
  current: (call: number) => ConfigSnapshotInput,
  delay: number | ((call: number) => number) = 0,
) {
  const seen: { ifNoneMatch: string | undefined }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server: Server = createServer((req: IncomingMessage, res) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const ifNoneMatch = req.headers['if-none-match'];
    const call = seen.length;
    seen.push({ ifNoneMatch });
    const snapshot = current(call);
    setTimeout(
      () => {
        const etag = `"v${String(snapshot.version)}-${(snapshot.checksum ?? '').slice(0, 16)}"`;
        res.setHeader('etag', etag);
        if (ifNoneMatch === etag) res.writeHead(304).end();
        else
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(snapshot));
        inFlight--;
      },
      typeof delay === 'number' ? delay : delay(call),
    );
  });
  return {
    seen,
    maxInFlight: () => maxInFlight,
    listen: () =>
      new Promise<string>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

describe('snapshot sync', () => {
  it('a start from an identical disk snapshot still revalidates with the ETag', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cfg-'));
    await writeFile(join(dataDir, 'snapshot.json'), JSON.stringify(snap(7)));
    const api = controlApi(() => snap(7));
    servers.push(api);
    const s = await store({ dataDir, controlApiUrl: await api.listen() });
    await s.start();
    s.stop();
    await s.sync();
    await s.sync();
    expect(api.seen.map((r) => r.ifNoneMatch)).toEqual([
      undefined,
      `"v7-${'a'.repeat(16)}"`,
      `"v7-${'a'.repeat(16)}"`,
    ]);
    expect(s.current?.version).toBe(7);
  });

  it('runs one request at a time and folds calls made meanwhile into one more round', async () => {
    let version = 1;
    const api = controlApi(() => snap(version, String(version).repeat(64)), 50);
    servers.push(api);
    const s = await store({ controlApiUrl: await api.listen() });
    const first = s.sync();
    version = 2;
    // A timer tick and a Valkey notice arrive while the first request is still open.
    const second = s.sync();
    const third = s.sync();
    await Promise.all([first, second, third]);
    expect(api.maxInFlight()).toBe(1);
    expect(api.seen).toHaveLength(2);
    expect(s.current?.version).toBe(2);
  });

  it('a late response can never roll back a newer snapshot', async () => {
    // The first request reads v1 and answers slowly; the second reads v2 and answers fast. If both
    // were in flight together, v1 would land last and win (control-api may lower the version).
    const api = controlApi(
      (call) => (call === 0 ? snap(1, '1'.repeat(64)) : snap(2, '2'.repeat(64))),
      (call) => (call === 0 ? 80 : 5),
    );
    servers.push(api);
    const s = await store({ controlApiUrl: await api.listen() });
    const first = s.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await Promise.all([first, s.sync()]);
    expect(s.current?.version).toBe(2);
  });
});
