/**
 * Exact response cache entries and their purge (card 43.1), shared by the gateway (which stores
 * and serves entries) and control-api (which purges them from the API and the dashboard).
 *
 * An entry key is `<organization>|<project>|<model id>|<namespace>|<hash>`, stored in Valkey under
 * `EXACT_CACHE_PREFIX`. A purge names an organization and optionally a project, a model and a
 * namespace: control-api deletes the matching Valkey entries at once and appends the purge to a
 * short log with a sequence number. Every gateway replica polls the sequence and drops the
 * matching entries of its own in-memory cache, so a purge reaches all replicas. A forced refresh
 * logs its one entry key the same way (`invalidateExactCacheEntry`), so the other replicas drop the
 * in-memory copy of the answer it replaced.
 *
 * The Valkey client is typed structurally so this package does not depend on ioredis.
 */

/** Valkey prefix of exact cache entries. */
export const EXACT_CACHE_PREFIX = 'dirouter:cache:exact:';
/** Sequence number of the latest purge (INCR). */
export const CACHE_PURGE_SEQ_KEY = 'dirouter:cache:purge:seq';
/** Recent purges, newest first (JSON `CachePurgeRecord`), trimmed to `CACHE_PURGE_LOG_SIZE`. */
export const CACHE_PURGE_LOG_KEY = 'dirouter:cache:purge:log';
export const CACHE_PURGE_LOG_SIZE = 1_000;

/** A namespace a client may name in `x-dirouter-cache-namespace`. */
export const CACHE_NAMESPACE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface CacheEntryScope {
  organizationId: string;
  projectId: string;
  modelId: string;
  /** Empty for requests without a namespace. */
  namespace: string;
}

/** What a purge removes: everything of the organization, narrowed by any field that is set. */
export interface CachePurge {
  organizationId: string;
  projectId?: string | undefined;
  modelId?: string | undefined;
  namespace?: string | undefined;
  /**
   * One exact entry key: only that entry. Logged by a forced refresh (`x-dirouter-cache:
   * refresh`) so the other replicas drop their in-memory copy of the entry it replaced.
   */
  key?: string | undefined;
}

export interface CachePurgeRecord extends CachePurge {
  seq: number;
  at: string;
}

const SEP = '|';

export function exactCacheEntryKey(scope: CacheEntryScope, hash: string): string {
  return [scope.organizationId, scope.projectId, scope.modelId, scope.namespace, hash].join(SEP);
}

/** The scope of an entry key, or undefined for a key of another format. */
export function parseExactCacheEntryKey(key: string): CacheEntryScope | undefined {
  const parts = key.split(SEP);
  if (parts.length !== 5) return undefined;
  const [organizationId = '', projectId = '', modelId = '', namespace = ''] = parts;
  return { organizationId, projectId, modelId, namespace };
}

export function purgeMatches(key: string, purge: CachePurge): boolean {
  const scope = parseExactCacheEntryKey(key);
  if (!scope || scope.organizationId !== purge.organizationId) return false;
  if (purge.key !== undefined && key !== purge.key) return false;
  if (purge.projectId !== undefined && scope.projectId !== purge.projectId) return false;
  if (purge.modelId !== undefined && scope.modelId !== purge.modelId) return false;
  if (purge.namespace !== undefined && scope.namespace !== purge.namespace) return false;
  return true;
}

/** Glob-escapes a value for SCAN MATCH. */
const glob = (value: string) => value.replace(/[*?[\]\\]/g, (c) => `\\${c}`);

/** SCAN MATCH pattern of the Valkey entries a purge removes. */
export function purgeScanPattern(purge: CachePurge, prefix = EXACT_CACHE_PREFIX): string {
  if (purge.key !== undefined) return `${glob(prefix)}${glob(purge.key)}`;
  const part = (value: string | undefined) => (value === undefined ? '*' : glob(value));
  return `${glob(prefix)}${[
    glob(purge.organizationId),
    part(purge.projectId),
    part(purge.modelId),
    part(purge.namespace),
    '*',
  ].join(SEP)}`;
}

/** The Valkey commands a purge needs (ioredis has them all). */
export interface CachePurgeRedis {
  incr(key: string): Promise<number>;
  lpush(key: string, ...values: string[]): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  get(key: string): Promise<string | null>;
  scan(
    cursor: string,
    matchToken: 'MATCH',
    pattern: string,
    countToken: 'COUNT',
    count: number,
  ): Promise<[string, string[]]>;
  unlink(...keys: string[]): Promise<number>;
}

/**
 * Purges exact cache entries: logs the purge for the gateway replicas, then deletes the matching
 * Valkey entries. Returns the purge's sequence number and how many Valkey entries it deleted.
 */
/** Appends a purge to the log the gateway replicas poll; returns its sequence number. */
async function logPurge(
  redis: Pick<CachePurgeRedis, 'incr' | 'lpush' | 'ltrim'>,
  purge: CachePurge,
  now: () => Date = () => new Date(),
): Promise<number> {
  const seq = await redis.incr(CACHE_PURGE_SEQ_KEY);
  const record: CachePurgeRecord = {
    seq,
    at: now().toISOString(),
    organizationId: purge.organizationId,
    ...(purge.projectId !== undefined ? { projectId: purge.projectId } : {}),
    ...(purge.modelId !== undefined ? { modelId: purge.modelId } : {}),
    ...(purge.namespace !== undefined ? { namespace: purge.namespace } : {}),
    ...(purge.key !== undefined ? { key: purge.key } : {}),
  };
  await redis.lpush(CACHE_PURGE_LOG_KEY, JSON.stringify(record));
  await redis.ltrim(CACHE_PURGE_LOG_KEY, 0, CACHE_PURGE_LOG_SIZE - 1);
  return seq;
}

/**
 * Tells every replica that one exact entry changed (a forced refresh stored a fresh answer in
 * Valkey): each drops its in-memory copy of that key and reads the new one from Valkey. Valkey's
 * entry is left in place. Returns the sequence number, or undefined for a key of another format.
 */
export async function invalidateExactCacheEntry(
  redis: Pick<CachePurgeRedis, 'incr' | 'lpush' | 'ltrim'>,
  key: string,
  options: { now?: () => Date } = {},
): Promise<number | undefined> {
  const scope = parseExactCacheEntryKey(key);
  if (!scope) return undefined;
  return logPurge(redis, { organizationId: scope.organizationId, key }, options.now);
}

export async function purgeExactCache(
  redis: CachePurgeRedis,
  purge: CachePurge,
  options: { prefix?: string; now?: () => Date } = {},
): Promise<{ seq: number; deleted: number }> {
  const seq = await logPurge(redis, purge, options.now);
  const pattern = purgeScanPattern(purge, options.prefix);
  let cursor = '0';
  let deleted = 0;
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1_000);
    cursor = next;
    if (keys.length > 0) deleted += await redis.unlink(...keys);
  } while (cursor !== '0');
  return { seq, deleted };
}

/**
 * The purges after `since`, oldest first. `complete` is false when the log no longer reaches back
 * that far (more than `CACHE_PURGE_LOG_SIZE` purges since), so the caller cannot tell what was
 * purged and should drop everything it holds.
 */
export async function purgesSince(
  redis: Pick<CachePurgeRedis, 'get' | 'lrange'>,
  since: number,
): Promise<{ seq: number; purges: CachePurgeRecord[]; complete: boolean }> {
  const seq = Number((await redis.get(CACHE_PURGE_SEQ_KEY)) ?? 0);
  if (seq <= since) return { seq, purges: [], complete: true };
  const wanted = seq - since;
  const raw = await redis.lrange(
    CACHE_PURGE_LOG_KEY,
    0,
    Math.min(wanted, CACHE_PURGE_LOG_SIZE) - 1,
  );
  const purges: CachePurgeRecord[] = [];
  for (const line of raw) {
    try {
      const record = JSON.parse(line) as CachePurgeRecord;
      if (typeof record.seq === 'number' && record.seq > since) purges.push(record);
    } catch {
      // An unreadable line is skipped; `complete` below catches the gap.
    }
  }
  purges.sort((a, b) => a.seq - b.seq);
  return { seq, purges, complete: purges.length >= wanted };
}
