import type { CollectionConfig, WatcherConfig } from "./types.js";

/** Narrow slice of a MongoDB Collection - a real driver Collection satisfies this as-is. */
export interface RegistryCollectionLike {
  find(filter: Record<string, unknown>): { toArray(): Promise<Array<{ _id: string; namespace: string }>> };
}

// Figures out which collections to watch. Explicit config.collections
// always wins - deterministic, easiest to reason about for tests/demos.
// Left empty, falls back to the self-describing __cache_coherence_registry__
// collection that attachCacheCoherence upserts into as app processes run.
// The point of that fallback: a filesystem scan for "which modules use this
// cache" only works if the watcher lives inside the same app process tree.
// Once the watcher is its own standalone service, it needs some other way
// to learn what to watch - this collection is that.
export async function resolveCollections(
  config: WatcherConfig,
  registry: RegistryCollectionLike
): Promise<CollectionConfig[]> {
  if (config.collections && config.collections.length > 0) {
    return config.collections;
  }

  const docs = await registry.find({}).toArray();
  return docs.map((doc) => ({ name: doc._id, namespace: doc.namespace }));
}

export interface StartDiscoveryPollingOptions {
  config: WatcherConfig;
  registry: RegistryCollectionLike;
  onUpdate: (collections: CollectionConfig[]) => void;
  /** Swap in fake timers for tests. */
  setIntervalFn?: (callback: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

export interface DiscoveryHandle {
  stop(): void;
}

// Resolves collections once at startup. If we're on the Mongo-registry path
// (no explicit config.collections), also re-polls on an interval so a newly
// registered collection gets picked up without restarting the watcher. An
// explicit list skips all of that - onUpdate just fires synchronously and
// there's nothing else to do.
export function startDiscoveryPolling(options: StartDiscoveryPollingOptions): DiscoveryHandle {
  const { config, registry, onUpdate } = options;
  const setIntervalFn = options.setIntervalFn ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((handle: unknown) => clearInterval(handle as NodeJS.Timeout));

  if (config.collections && config.collections.length > 0) {
    onUpdate(config.collections);
    return { stop() {} };
  }

  const poll = () => {
    resolveCollections(config, registry).then(onUpdate);
  };
  poll();

  const intervalMs = config.discoveryPollIntervalMs ?? 30000;
  const timer = setIntervalFn(poll, intervalMs);
  return {
    stop() {
      clearIntervalFn(timer);
    },
  };
}
