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

export interface CollectionConfig {
  name: string;
  /** Overrides `defaultNamespace` for this collection's cache keys. */
  namespace?: string;
}

export interface WatcherConfig {
  mongoUri: string;
  /** Skip this only if mongoUri already names a database - otherwise the driver quietly falls back to "test", which is rarely what anyone wants. */
  dbName?: string;
  redisUrl: string;
  /** Must match the app's own TwoTierCache namespace, or the computed keys won't line up. Used for any collection that doesn't set its own namespace. */
  defaultNamespace: string;
  /** Explicit list. Omit it to fall back to Mongo-registry discovery - see discovery.ts. */
  collections?: CollectionConfig[];
  /** Default true. The watcher has no real reason to default this off the way the in-process hook does. */
  broadcast?: boolean;
  /** Re-poll interval for registry discovery, in ms. Default 30000. */
  discoveryPollIntervalMs?: number;
  /** /health + /metrics port when run via the CLI. Default 3100. */
  httpPort?: number;
  logger?: Logger;
}
