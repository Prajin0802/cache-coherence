import { LRUCache } from "lru-cache";
import type { Broadcaster, CacheLocator, EvictOptions, Logger, MetricsRecorder, RemoteStore, StoreOptions } from "./types.js";
import { noopMetrics, silentLogger } from "./types.js";

export interface TwoTierCacheOptions {
  /** Namespaces this cache's keys and broadcast channel away from anything else on the same remote store. */
  namespace: string;
  remote: RemoteStore;
  /** Omit for single-instance use; set this to get cross-process local-tier eviction. */
  broadcaster?: Broadcaster;
  metrics?: MetricsRecorder;
  logger?: Logger;
  /** Used when a store() call doesn't pass its own ttlSeconds. */
  defaultTtlSeconds?: number;
  localCapacity?: number;
  localTtlSeconds?: number;
}

// A read-through cache: hot local tier, shared remote tier behind it.
// Nothing unusual about that part. What makes it a *coherence* primitive
// specifically is that evict() is the one door every invalidation path in
// this library has to walk through — the Mongoose hook, the watcher, both.
export class TwoTierCache {
  private readonly local: LRUCache<string, string>;
  private readonly remote: RemoteStore;
  private readonly broadcaster: Broadcaster | undefined;
  private readonly metrics: MetricsRecorder;
  private readonly logger: Logger;
  private readonly namespace_: string;
  private readonly defaultTtlSeconds: number;
  private readonly evictionChannel: string | undefined;
  private readonly listening: Promise<void>;

  constructor(options: TwoTierCacheOptions) {
    this.namespace_ = options.namespace;
    this.remote = options.remote;
    this.broadcaster = options.broadcaster;
    this.metrics = options.metrics ?? noopMetrics;
    this.logger = options.logger ?? silentLogger;
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? 300;
    this.local = new LRUCache({
      max: options.localCapacity ?? 5000,
      ttl: (options.localTtlSeconds ?? 60) * 1000,
    });

    if (this.broadcaster) {
      this.evictionChannel = `${this.namespace_}/evictions`;
      this.listening = this.broadcaster.listen(this.evictionChannel, (key) => {
        this.local.delete(key);
        this.metrics.recordEvictionReceived();
      });
    } else {
      this.listening = Promise.resolve();
    }
  }

  /** Resolves once the broadcast subscription is actually live — await it before relying on cross-process eviction. */
  async whenReady(): Promise<void> {
    await this.listening;
  }

  get namespace(): string {
    return this.namespace_;
  }

  keyFor(locator: CacheLocator): string {
    return `${this.namespace_}/${locator.scope}/${locator.id}`;
  }

  async lookup(locator: CacheLocator): Promise<string | null> {
    return (await this.lookupWithTier(locator)).value;
  }

  /** Same as lookup(), but tells you which tier answered — local, remote, or neither. The demo app's X-Cache-Tier header is built directly off this. */
  async lookupWithTier(locator: CacheLocator): Promise<{ value: string | null; tier: "local" | "remote" | "miss" }> {
    const key = this.keyFor(locator);
    const local = this.local.get(key);
    if (local !== undefined) {
      this.metrics.recordLookup("local-hit", locator.scope);
      return { value: local, tier: "local" };
    }
    this.metrics.recordLookup("local-miss", locator.scope);

    try {
      const remote = await this.remote.read(key);
      this.metrics.recordLookup(remote !== null ? "remote-hit" : "remote-miss", locator.scope);
      // a remote hit is by definition current, so promoting it into the
      // local tier doesn't add any staleness risk beyond what local TTL
      // already accepts
      if (remote !== null) this.local.set(key, remote);
      return { value: remote, tier: remote !== null ? "remote" : "miss" };
    } catch (err) {
      this.metrics.recordFault("read", locator.scope);
      this.logger.error("remote read failed", { key, err });
      return { value: null, tier: "miss" };
    }
  }

  async store(locator: CacheLocator, value: string, opts: StoreOptions = {}): Promise<void> {
    const ttl = opts.ttlSeconds ?? this.defaultTtlSeconds;
    if (ttl <= 0) return; // caller explicitly opted this value out of caching

    const key = this.keyFor(locator);
    const onlyIfAbsent = opts.onlyIfAbsent ?? true;

    let wrote: boolean;
    try {
      wrote = await this.remote.write(key, value, ttl, onlyIfAbsent);
    } catch (err) {
      this.metrics.recordFault("write", locator.scope);
      this.logger.error("remote write failed", { key, err });
      return;
    }

    if (!wrote) {
      // NX collision - someone else's value is authoritative now, so this
      // process's local tier shouldn't disagree with it
      this.local.delete(key);
      return;
    }

    this.metrics.recordWrite(locator.scope);
    if (opts.warmLocalTier) this.local.set(key, value);
  }

  async evict(locator: CacheLocator, opts: EvictOptions = {}): Promise<void> {
    const key = this.keyFor(locator);
    try {
      await this.remote.remove(key);
    } catch (err) {
      this.metrics.recordFault("remove", locator.scope);
      this.logger.error("remote remove failed", { key, err });
    }
    this.local.delete(key);
    this.metrics.recordEviction(locator.scope, !!opts.announce);

    if (opts.announce && this.broadcaster && this.evictionChannel) {
      await this.broadcaster.announce(this.evictionChannel, key);
    }
  }

  /** Serve from cache; on a full miss, run compute() and cache what it returns. */
  async loadOrCompute<T>(locator: CacheLocator, compute: () => Promise<T>, opts: StoreOptions = {}): Promise<T> {
    const cached = await this.lookup(locator);
    if (cached !== null) return JSON.parse(cached) as T;

    const value = await compute();
    await this.store(locator, JSON.stringify(value), opts);
    return value;
  }
}
