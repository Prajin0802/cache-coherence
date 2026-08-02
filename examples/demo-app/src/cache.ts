import { RedisBroadcaster, RedisRemoteStore, TwoTierCache } from "cache-coherence";
import { Redis } from "ioredis";

const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";

// A dedicated subscriber connection: a Redis connection that has SUBSCRIBEd
// can no longer issue ordinary commands, so it can't double as the client
// RedisRemoteStore reads/writes through.
const remoteClient = new Redis(redisUrl);
const subscriberClient = new Redis(redisUrl);

export const cache = new TwoTierCache({
  namespace: "inventory-demo",
  remote: new RedisRemoteStore(remoteClient),
  broadcaster: new RedisBroadcaster({ subscriber: subscriberClient, publisher: remoteClient }),
  defaultTtlSeconds: 300,
});
