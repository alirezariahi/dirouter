/**
 * Keeps ConfigSnapshot in memory and on disk, and syncs it with control-api (card 4.2).
 *
 * - Boot: load the disk copy first (the gateway still works if control-api is unavailable).
 * - Then periodic long-poll with ETag; an older version or unknown schemaVersion is rejected.
 * - Atomic swap: each request sees one fixed snapshot.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ConfigSnapshot, type VirtualKeyConfig } from '@dirouter/contracts';
import {
  type HealthRegistry,
  RouteIndex,
  Router,
  RulesEngine,
  SplitIndex,
} from '@dirouter/routing';
import { decrypt, type Keyring, type Logger } from '@dirouter/shared';

export class LoadedConfig {
  readonly router: Router;
  /** Conditional routing rules, compiled once per snapshot (card 32.2). */
  readonly rules: RulesEngine;
  /** Canary and percentage traffic splits (card 32.3). */
  readonly splits: SplitIndex;
  readonly keysByHash = new Map<string, VirtualKeyConfig>();
  readonly #secrets = new Map<string, string>();
  /**
   * Freshness (ADR 0006): whether a control-api feeds this gateway, and when this snapshot was
   * last confirmed by it (a 200 or a 304). Read by `settings.maxConfigAgeSeconds`.
   */
  managed = false;
  confirmedAt: number | undefined;

  constructor(
    readonly snapshot: ConfigSnapshot,
    health: HealthRegistry,
    private readonly keyring: Keyring,
  ) {
    this.router = new Router(new RouteIndex(snapshot), health);
    this.rules = new RulesEngine(snapshot.routingRules);
    this.splits = new SplitIndex(snapshot.trafficSplits);
    for (const key of snapshot.virtualKeys) this.keysByHash.set(key.hash, key);
  }

  get version(): number {
    return this.snapshot.version;
  }

  /**
   * Seconds since control-api last confirmed this snapshot; `undefined` for a standalone gateway
   * (no control-api), `Infinity` when it was loaded from disk and never confirmed.
   */
  ageSeconds(now = Date.now()): number | undefined {
    if (!this.managed) return undefined;
    return this.confirmedAt === undefined ? Infinity : (now - this.confirmedAt) / 1_000;
  }

  /** Decrypted credential key (lazy, in memory). */
  secret(credentialId: string, ciphertext: string): string {
    let value = this.#secrets.get(credentialId);
    if (value === undefined) {
      value = decrypt(this.keyring, ciphertext, credentialId);
      this.#secrets.set(credentialId, value);
    }
    return value;
  }
}

export interface ConfigStoreOptions {
  dataDir: string;
  controlApiUrl?: string;
  internalToken?: string;
  pollIntervalMs?: number;
  keyring: Keyring;
  health: HealthRegistry;
  logger: Logger;
}

export class ConfigStore {
  #current: LoadedConfig | undefined;
  #etag: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #lastSyncOk = false;
  /** The sync in flight; a gateway runs at most one, so responses can never apply out of order. */
  #syncing: Promise<void> | undefined;
  /** Counts sync requests; one that arrives while a round runs (timer or Valkey notice) adds a round. */
  #requests = 0;

  constructor(private readonly opts: ConfigStoreOptions) {}

  get current(): LoadedConfig | undefined {
    return this.#current;
  }

  get healthRegistry(): HealthRegistry {
    return this.opts.health;
  }

  get ready(): boolean {
    return this.#current !== undefined;
  }

  get lastSyncOk(): boolean {
    return this.#lastSyncOk;
  }

  get #file(): string {
    return join(this.opts.dataDir, 'snapshot.json');
  }

  /** Load from disk, then run one sync and start polling. */
  async start(): Promise<void> {
    try {
      this.apply(JSON.parse(await readFile(this.#file, 'utf8')), 'disk');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.opts.logger.warn({ err: error }, 'snapshot on disk is invalid; ignoring');
    }
    await this.sync();
    if (this.opts.controlApiUrl) {
      this.#timer = setInterval(() => void this.sync(), this.opts.pollIntervalMs ?? 2_000);
      this.#timer.unref();
    }
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  /** Apply a new snapshot; an older version is rejected. true means it was replaced. */
  apply(raw: unknown, source: string): boolean {
    return this.#accept(raw, source) === 'applied';
  }

  /** 'same' means the snapshot is valid and already the current one (version and checksum). */
  #accept(raw: unknown, source: string): 'applied' | 'same' | 'rejected' {
    const parsed = ConfigSnapshot.safeParse(raw);
    if (!parsed.success) {
      this.opts.logger.warn(
        { source, issues: parsed.error.issues.slice(0, 5) },
        'rejected invalid snapshot',
      );
      return 'rejected';
    }
    // control-api is the source of truth: any differing version from it is accepted (e.g. after a DB restore
    // or a dev test-snapshot replacement). The disk version is used only if it is newer.
    if (this.#current) {
      const same =
        parsed.data.version === this.#current.version &&
        parsed.data.checksum === this.#current.snapshot.checksum;
      if (same) return 'same';
      if (source !== 'control-api' && parsed.data.version <= this.#current.version)
        return 'rejected';
    }
    // Credentials that are active in the new snapshot become usable again.
    const previous = this.#current;
    this.#current = new LoadedConfig(parsed.data, this.opts.health, this.opts.keyring);
    this.#current.managed = this.opts.controlApiUrl !== undefined;
    if (previous) {
      const oldSecrets = new Map(
        previous.snapshot.providers.flatMap((p) => p.credentials.map((c) => [c.id, c.secret])),
      );
      for (const p of parsed.data.providers)
        for (const c of p.credentials)
          if (oldSecrets.get(c.id) !== c.secret) this.opts.health.enableCredential(c.id);
    }
    this.opts.logger.info({ version: parsed.data.version, source }, 'config snapshot applied');
    return 'applied';
  }

  /**
   * Fetch the snapshot from control-api. Calls while one is in flight do not start a second request;
   * they get one more round after it, so a notice that arrives mid-request is never missed.
   */
  sync(): Promise<void> {
    if (!this.opts.controlApiUrl) return Promise.resolve();
    this.#requests++;
    if (this.#syncing) return this.#syncing;
    const run = async () => {
      try {
        let served: number;
        do {
          served = this.#requests;
          await this.#syncOnce();
        } while (this.#requests !== served);
      } finally {
        this.#syncing = undefined;
      }
    };
    this.#syncing = run();
    return this.#syncing;
  }

  async #syncOnce(): Promise<void> {
    try {
      const res = await fetch(`${this.opts.controlApiUrl ?? ''}/internal/config/snapshot`, {
        headers: {
          authorization: `Bearer ${this.opts.internalToken ?? ''}`,
          ...(this.#etag ? { 'if-none-match': this.#etag } : {}),
        },
        signal: AbortSignal.timeout(5_000),
      });
      this.#lastSyncOk = res.status === 200 || res.status === 304;
      if (res.status === 304) {
        if (this.#current) this.#current.confirmedAt = Date.now();
        return;
      }
      if (res.status !== 200) return;
      const body: unknown = await res.json();
      const outcome = this.#accept(body, 'control-api');
      if (outcome !== 'rejected') {
        // A 200 confirms whatever is current now: the new snapshot, or the same one again.
        if (this.#current) this.#current.confirmedAt = Date.now();
        // An identical snapshot (e.g. the one loaded from disk at start) also sets the ETag;
        // otherwise every poll would download the full snapshot until the next change.
        this.#etag = res.headers.get('etag') ?? undefined;
      }
      if (outcome === 'applied') await this.#persist(body);
    } catch (error) {
      this.#lastSyncOk = false;
      this.opts.logger.debug({ err: error }, 'config sync failed; keeping current snapshot');
    }
  }

  async #persist(body: unknown): Promise<void> {
    await mkdir(this.opts.dataDir, { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await writeFile(tmp, JSON.stringify(body));
    await rename(tmp, this.#file);
  }
}
