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
  /** Which database to watch collections in. Omit only if `mongoUri` already names one in its path — otherwise the driver silently falls back to a database named "test", which is almost never what's intended. */
  dbName?: string;
  redisUrl: string;
  /** Used for any collection that doesn't specify its own `namespace` — must match the app process's TwoTierCache namespace for the computed cache key to line up. */
  defaultNamespace: string;
  /** Explicit collection list. Omit to discover via the self-describing Mongo registry collection instead — see discovery.ts. */
  collections?: CollectionConfig[];
  /** Publish evictions so app-instance local tiers evict too, not just the remote tier. Defaults to true — unlike the in-process hook, the watcher has no reason to default this off. */
  broadcast?: boolean;
  /** How often to re-poll the Mongo registry collection when `collections` is omitted. Defaults to 30000. */
  discoveryPollIntervalMs?: number;
  /** Port for the /health and /metrics HTTP server when run via the CLI. Defaults to 3100. */
  httpPort?: number;
  logger?: Logger;
}
