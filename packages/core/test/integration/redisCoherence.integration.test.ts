import RedisMock from "ioredis-mock";
import { describe, expect, it } from "vitest";
import { TwoTierCache } from "../../src/TwoTierCache.js";
import { RedisRemoteStore } from "../../src/backends/RedisRemoteStore.js";
import { RedisBroadcaster } from "../../src/pubsub/RedisBroadcaster.js";

/**
 * Exercises the actual Redis-shaped backends together, not just each in
 * isolation against a mock — the M2 checkpoint from the project plan:
 * two TwoTierCache instances sharing one Redis deployment, an announced
 * eviction on one reaching the other's local tier via pub/sub.
 *
 * Each instance gets its own connection objects (sharing the same
 * underlying data via ioredis-mock's `{ data }` option) because a real
 * Redis connection that has SUBSCRIBEd can no longer issue ordinary
 * commands — reusing one connection for both roles would silently break
 * the remote-store reads/writes, which is exactly why the library's
 * Broadcaster contract demands a dedicated subscriber connection.
 */
function makeSharedRedisCache(namespace: string, root: RedisMock) {
  const remoteClient = new RedisMock(undefined, { data: root });
  const subscriberClient = new RedisMock(undefined, { data: root });
  const remote = new RedisRemoteStore(remoteClient);
  const broadcaster = new RedisBroadcaster({ subscriber: subscriberClient, publisher: remoteClient });
  return new TwoTierCache({ namespace, remote, broadcaster });
}

describe("TwoTierCache over Redis-backed store + broadcaster", () => {
  it("propagates an announced eviction from one instance to another instance's local tier", async () => {
    const root = new RedisMock();
    const writer = makeSharedRedisCache("shared", root);
    const reader = makeSharedRedisCache("shared", root);
    await writer.whenReady();
    await reader.whenReady();

    const locator = { scope: "products", id: "p1" };
    await writer.store(locator, JSON.stringify({ stock: 10 }), { warmLocalTier: true });
    expect(await reader.lookup(locator)).toBe(JSON.stringify({ stock: 10 }));

    // an out-of-band write the reader's local tier doesn't know about yet
    await root.set(reader.keyFor(locator), JSON.stringify({ stock: 999 }));
    expect(await reader.lookup(locator)).toBe(JSON.stringify({ stock: 10 })); // still stale, served locally

    await writer.evict(locator, { announce: true });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await reader.lookup(locator)).toBeNull(); // reader's local tier was told to drop it
  });

  it("without announce, a second instance's local tier stays stale until its own TTL expiry", async () => {
    const root = new RedisMock();
    const writer = makeSharedRedisCache("shared", root);
    const reader = makeSharedRedisCache("shared", root);
    await writer.whenReady();
    await reader.whenReady();

    const locator = { scope: "products", id: "p2" };
    await writer.store(locator, "v1", { warmLocalTier: true });
    expect(await reader.lookup(locator)).toBe("v1");

    await writer.evict(locator); // no announce
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await reader.lookup(locator)).toBe("v1"); // reader never heard about it
  });
});
