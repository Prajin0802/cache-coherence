import type { CollectionConfig, WatcherConfig } from "./types.js";

/** The subset of a MongoDB Collection this needs — a real `mongodb` driver Collection satisfies this structurally. */
export interface RegistryCollectionLike {
  find(filter: Record<string, unknown>): { toArray(): Promise<Array<{ _id: string; namespace: string }>> };
}

/**
 * Resolves which collections to watch. An explicit `config.collections`
 * list always wins (deterministic — best for tests/demos); an empty or
 * omitted list falls back to the self-describing `__cache_coherence_registry__`
 * collection that `attachCacheCoherence` upserts into as app processes run
 * their hooks. This is the generalization of Hitwicket's filesystem-scan
 * discovery, which only worked because its watcher lived in the same
 * monolith as the datastore modules it scanned.
 */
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
  /** Injectable for tests; default global setInterval/clearInterval. */
  setIntervalFn?: (callback: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

export interface DiscoveryHandle {
  stop(): void;
}

/**
 * Resolves collections once at startup and, only when discovery is via the
 * Mongo registry (no explicit `config.collections`), re-polls on an
 * interval so newly-registered collections get picked up without a
 * watcher restart. An explicit config list needs no I/O and no polling —
 * `onUpdate` fires synchronously so callers don't have to special-case it.
 */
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
