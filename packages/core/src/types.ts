/**
 * A cache-coherence library for Mongoose that treats invalidation as a
 * structural guarantee rather than a call-site discipline problem.
 */

/** Addresses one cached value: a data domain (`scope`) plus an instance (`id`). */
export interface CacheLocator {
  scope: string;
  id: string;
}

export interface StoreOptions {
  /** Seconds to live. 0 or negative means "don't cache this value at all". Omit for the cache's default. */
  ttlSeconds?: number;
  /** Populate the local (in-process) tier as well as the remote tier. */
  warmLocalTier?: boolean;
  /** Only write if absent (SET NX semantics). Defaults to true. */
  onlyIfAbsent?: boolean;
}

export interface EvictOptions {
  /** Publish the eviction to other process instances so they drop their local copy too. Defaults to false. */
  announce?: boolean;
}

/** The remote (shared, cross-process) half of the two-tier cache. Redis is the reference implementation; anything satisfying this shape works. */
export interface RemoteStore {
  read(key: string): Promise<string | null>;
  write(key: string, value: string, ttlSeconds: number, onlyIfAbsent: boolean): Promise<boolean>;
  remove(key: string): Promise<void>;
}

/** Cross-process fan-out for local-tier eviction. Requires two physical connections when backed by Redis, because a subscribing connection cannot issue ordinary commands. */
export interface Broadcaster {
  listen(channel: string, onMessage: (payload: string) => void): Promise<void>;
  announce(channel: string, payload: string): Promise<void>;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const silentLogger: Logger = {
  debug() {},
  warn() {},
  error() {},
};

/** Recorder interface so the core library never hard-requires prom-client. */
export interface MetricsRecorder {
  recordLookup(outcome: "local-hit" | "local-miss" | "remote-hit" | "remote-miss", scope: string): void;
  recordWrite(scope: string): void;
  recordEviction(scope: string, announced: boolean): void;
  recordEvictionReceived(): void;
  recordFault(operation: "read" | "write" | "remove", scope: string): void;
  recordUnresolvedId(collection: string, operation: string): void;
}

export const noopMetrics: MetricsRecorder = {
  recordLookup() {},
  recordWrite() {},
  recordEviction() {},
  recordEvictionReceived() {},
  recordFault() {},
  recordUnresolvedId() {},
};
