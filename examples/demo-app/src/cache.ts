import { RedisBroadcaster, RedisRemoteStore, TwoTierCache } from "cache-coherence";
import { Redis } from "ioredis";

const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";

// needs its own connection - once a Redis client SUBSCRIBEs it can't run
// ordinary commands anymore, so this can't share the client RedisRemoteStore uses
const remoteClient = new Redis(redisUrl);
const subscriberClient = new Redis(redisUrl);

export const cache = new TwoTierCache({
  namespace: "inventory-demo",
  remote: new RedisRemoteStore(remoteClient),
  broadcaster: new RedisBroadcaster({ subscriber: subscriberClient, publisher: remoteClient }),
  defaultTtlSeconds: 300,
});
