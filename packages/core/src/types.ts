// Structural cache invalidation for Mongoose - hooks handle it automatically
// instead of relying on every call site remembering to invalidate.

/** One cached value = a domain (`scope`) + an instance within it (`id`). */
export interface CacheLocator {
  scope: string;
  id: string;
}

export interface StoreOptions {
  /** 0 or negative skips caching entirely. Omit to use the cache's default. */
  ttlSeconds?: number;
  /** Also populate the local in-process tier, not just remote. */
  warmLocalTier?: boolean;
  /** SET NX semantics - only write if nothing's there yet. Default true. */
  onlyIfAbsent?: boolean;
}

export interface EvictOptions {
  /** Tell other process instances to drop their local copy too. Default false. */
  announce?: boolean;
}

/** The shared, cross-process half of the cache. Redis is the reference; anything with this shape works. */
export interface RemoteStore {
  read(key: string): Promise<string | null>;
  write(key: string, value: string, ttlSeconds: number, onlyIfAbsent: boolean): Promise<boolean>;
  remove(key: string): Promise<void>;
}

/** Fans local-tier evictions out cross-process. On Redis this needs two physical connections - a subscribed one can't run ordinary commands. */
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

/** Decouples this library from prom-client - only pay for it if you actually use the metrics entry point. */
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
