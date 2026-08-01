import type { TwoTierCache } from "./TwoTierCache.js";

export interface RegisteredCollection {
  collectionName: string;
  namespace: string;
  cache: TwoTierCache;
  autoInvalidateEnabled: boolean;
}

/**
 * Process-wide record of which collections this process has wired up for
 * cache coherence. Populated lazily by the plugin the first time a hook
 * actually fires (collection names aren't knowable at schema-attach time —
 * see plugin.ts). The change-stream watcher (packages/watcher) reads an
 * equivalent record persisted to Mongo, built from the same registration
 * calls; this in-memory copy exists for same-process introspection and tests.
 */
const collections = new Map<string, RegisteredCollection>();

export function registerCollection(entry: RegisteredCollection): void {
  if (!collections.has(entry.collectionName)) collections.set(entry.collectionName, entry);
}

export function lookupCollection(collectionName: string): RegisteredCollection | undefined {
  return collections.get(collectionName);
}

export function registeredCollections(): RegisteredCollection[] {
  return [...collections.values()];
}

/** Test-only escape hatch — production code never needs to clear this. */
export function _resetRegistryForTests(): void {
  collections.clear();
}
