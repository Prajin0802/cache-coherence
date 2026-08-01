export { attachCacheCoherence } from "./plugin.js";
export type { AttachCacheCoherenceOptions, UnresolvedIdInfo } from "./plugin.js";

export { resolveDocId } from "./resolveDocId.js";

export { TwoTierCache } from "./TwoTierCache.js";
export type { TwoTierCacheOptions } from "./TwoTierCache.js";

export { InMemoryRemoteStore } from "./backends/InMemoryRemoteStore.js";
export { InMemoryBroadcaster } from "./pubsub/InMemoryBroadcaster.js";

export { RedisRemoteStore } from "./backends/RedisRemoteStore.js";
export type { RedisLike } from "./backends/RedisRemoteStore.js";
export { RedisBroadcaster } from "./pubsub/RedisBroadcaster.js";
export type { RedisBroadcasterOptions, RedisPublisherLike, RedisSubscriberLike } from "./pubsub/RedisBroadcaster.js";

export {
  registerCollection,
  lookupCollection,
  registeredCollections,
} from "./registry.js";
export type { RegisteredCollection } from "./registry.js";

export { silentLogger, noopMetrics } from "./types.js";
export type {
  CacheLocator,
  StoreOptions,
  EvictOptions,
  RemoteStore,
  Broadcaster,
  Logger,
  MetricsRecorder,
} from "./types.js";
