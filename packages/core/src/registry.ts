import type { TwoTierCache } from "./TwoTierCache.js";

export interface RegisteredCollection {
  collectionName: string;
  namespace: string;
  cache: TwoTierCache;
  autoInvalidateEnabled: boolean;
}

// Process-wide record of which collections got wired up for cache
// coherence in this process. Filled in lazily the first time a hook
// actually fires, since a collection name isn't knowable at schema-attach
// time (see plugin.ts). Same-process introspection/tests only - this is
// NOT what the watcher's Mongo-registry discovery reads (see
// packages/watcher/src/discovery.ts and the README's Known Limitations:
// nothing here currently persists to Mongo, so that discovery path only
// works if something else populates the registry collection).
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

/** Test-only. Nothing in production needs to clear this. */
export function _resetRegistryForTests(): void {
  collections.clear();
}
