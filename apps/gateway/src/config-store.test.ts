/** Snapshot acceptance rules in the gateway (card 4.2). */
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigSnapshotInput } from '@dirouter/contracts';
import { HealthRegistry } from '@dirouter/routing';
import { createLogger, generateKey, hashApiKey, parseKeyring } from '@dirouter/shared';
import { describe, expect, it } from 'vitest';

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

async function store(controlApiUrl?: string) {
  return new ConfigStore({
    ...(controlApiUrl ? { controlApiUrl, internalToken: 't'.repeat(32) } : {}),
    dataDir: await mkdtemp(join(tmpdir(), 'cfg-')),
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
      const s = await store(`http://127.0.0.1:${String(port)}`);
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
    const managed = await store('http://127.0.0.1:1');
    managed.apply(withKey(1), 'disk');
    expect(authenticate(managed.current!, RAW, PEPPER, '10.0.0.1').id).toBe('vk');
    const standalone = await store();
    standalone.apply(withKey(1, 60), 'disk');
    expect(standalone.current?.ageSeconds()).toBeUndefined();
    expect(authenticate(standalone.current!, RAW, PEPPER, '10.0.0.1').id).toBe('vk');
  });
});
