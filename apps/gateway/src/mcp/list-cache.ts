/**
 * A bounded cache with expiry, for what upstream MCP servers list (card 20.1). Lists are cached
 * per server, method and, for per-user servers (card 38.1), per user: without a bound the cache of
 * a replica would grow with every user who ever listed. Entries are kept in use order; when the
 * cache is full, expired entries go first, then the least recently used.
 */
export class ListCache<V> {
  readonly #entries = new Map<string, { value: V; until: number }>();

  constructor(
    private readonly max: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.#entries.size;
  }

  /** A fresh entry (and marks it used); an expired one is dropped. */
  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    if (entry.until <= this.now()) return undefined;
    this.#entries.set(key, entry);
    return entry.value;
  }

  /** The entry even if expired, without marking it used (what a server listed last). */
  peek(key: string): V | undefined {
    return this.#entries.get(key)?.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    this.#entries.delete(key);
    if (this.#entries.size >= this.max) {
      const now = this.now();
      for (const [k, entry] of this.#entries) if (entry.until <= now) this.#entries.delete(k);
      for (const k of this.#entries.keys()) {
        if (this.#entries.size < this.max) break;
        this.#entries.delete(k);
      }
    }
    this.#entries.set(key, { value, until: this.now() + ttlMs });
  }

  clear(): void {
    this.#entries.clear();
  }
}
