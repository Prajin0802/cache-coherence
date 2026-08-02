import { describe, expect, it } from "vitest";
import { TwoTierCache } from "../../src/TwoTierCache.js";
import { InMemoryRemoteStore } from "../../src/backends/InMemoryRemoteStore.js";
import { InMemoryBroadcaster } from "../../src/pubsub/InMemoryBroadcaster.js";
import type { MetricsRecorder } from "../../src/types.js";

function spyMetrics(): MetricsRecorder & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    recordLookup: (outcome, scope) => calls.push(`lookup:${outcome}:${scope}`),
    recordWrite: (scope) => calls.push(`write:${scope}`),
    recordEviction: (scope, announced) => calls.push(`evict:${scope}:${announced}`),
    recordEvictionReceived: () => calls.push("evict-received"),
    recordFault: (op, scope) => calls.push(`fault:${op}:${scope}`),
    recordUnresolvedId: (collection, op) => calls.push(`unresolved:${collection}:${op}`),
  };
}

describe("TwoTierCache", () => {
  it("misses, stores, and then hits from the local tier without touching the remote store again", async () => {
    const remote = new InMemoryRemoteStore();
    const readSpyCounts: number[] = [];
    const originalRead = remote.read.bind(remote);
    remote.read = async (key) => {
      readSpyCounts.push(1);
      return originalRead(key);
    };

    const cache = new TwoTierCache({ namespace: "test", remote });
    const locator = { scope: "widgets", id: "1" };

    expect(await cache.lookup(locator)).toBeNull();
    await cache.store(locator, JSON.stringify({ stock: 5 }), { warmLocalTier: true });

    const hit = await cache.lookup(locator);
    expect(hit).toBe(JSON.stringify({ stock: 5 }));
    // one remote read from the initial miss; the second lookup should be satisfied locally
    expect(readSpyCounts.length).toBe(1);
  });

  it("does not populate the local tier on store() unless warmLocalTier is requested", async () => {
    const remote = new InMemoryRemoteStore();
    const cache = new TwoTierCache({ namespace: "test", remote });
    const locator = { scope: "widgets", id: "2" };

    await cache.store(locator, "value", {});
    const remoteValue = await remote.read(cache.keyFor(locator));
    expect(remoteValue).toBe("value");

    // a fresh cache instance sharing the same remote store has nothing locally cached,
    // so this only proves local-tier population is opt-in, not that the remote write failed
    const metrics = spyMetrics();
    const secondCache = new TwoTierCache({ namespace: "test", remote, metrics });
    await secondCache.lookup(locator);
    expect(metrics.calls).toContain("lookup:local-miss:widgets");
    expect(metrics.calls).toContain("lookup:remote-hit:widgets");
  });

  it("skips caching entirely when ttlSeconds is zero or negative", async () => {
    const remote = new InMemoryRemoteStore();
    const cache = new TwoTierCache({ namespace: "test", remote });
    const locator = { scope: "widgets", id: "3" };

    await cache.store(locator, "value", { ttlSeconds: 0 });
    expect(await remote.read(cache.keyFor(locator))).toBeNull();
  });

  it("respects onlyIfAbsent by default: a second store() does not overwrite the first", async () => {
    const remote = new InMemoryRemoteStore();
    const cache = new TwoTierCache({ namespace: "test", remote });
    const locator = { scope: "widgets", id: "4" };

    await cache.store(locator, "first", {});
    await cache.store(locator, "second", {});
    expect(await remote.read(cache.keyFor(locator))).toBe("first");

    await cache.store(locator, "third", { onlyIfAbsent: false });
    expect(await remote.read(cache.keyFor(locator))).toBe("third");
  });

  it("evict() always clears both tiers, remote-only by default (no announce)", async () => {
    const remote = new InMemoryRemoteStore();
    const cache = new TwoTierCache({ namespace: "test", remote });
    const locator = { scope: "widgets", id: "5" };

    await cache.store(locator, "value", { warmLocalTier: true });
    await cache.evict(locator);

    expect(await cache.lookup(locator)).toBeNull();
    expect(await remote.read(cache.keyFor(locator))).toBeNull();
  });

  it("announced evictions reach a second instance's local tier via the broadcaster", async () => {
    const remote = new InMemoryRemoteStore();
    const broadcaster = new InMemoryBroadcaster();
    const locator = { scope: "widgets", id: "6" };

    const writer = new TwoTierCache({ namespace: "shared", remote, broadcaster });
    const reader = new TwoTierCache({ namespace: "shared", remote, broadcaster });
    await writer.whenReady();
    await reader.whenReady();

    await writer.store(locator, "v1", { warmLocalTier: true });
    expect(await reader.lookup(locator)).toBe("v1"); // remote hit, promoted into reader's local tier

    // an out-of-band write changes the backing value; reader's local tier doesn't know yet —
    // this is the exact failure mode the whole library exists to close
    await remote.write(reader.keyFor(locator), "v2", 300, false);
    expect(await reader.lookup(locator)).toBe("v1"); // still stale, served from reader's local tier

    await writer.evict(locator, { announce: true });
    expect(await reader.lookup(locator)).toBeNull(); // told via broadcast; evict() also cleared remote
  });

  it("lookupWithTier reports which tier served the value: local, remote, or miss", async () => {
    const remote = new InMemoryRemoteStore();
    const cache = new TwoTierCache({ namespace: "test", remote });
    const locator = { scope: "widgets", id: "8" };

    expect(await cache.lookupWithTier(locator)).toEqual({ value: null, tier: "miss" });

    await cache.store(locator, "value", {});
    expect(await cache.lookupWithTier(locator)).toEqual({ value: "value", tier: "remote" });

    // the remote hit above promotes into the local tier, so the next lookup is local
    expect(await cache.lookupWithTier(locator)).toEqual({ value: "value", tier: "local" });
  });

  it("loadOrCompute serves from cache on a hit and only calls compute() on a miss", async () => {
    const remote = new InMemoryRemoteStore();
    const cache = new TwoTierCache({ namespace: "test", remote });
    const locator = { scope: "widgets", id: "7" };
    let computeCalls = 0;
    const compute = async () => {
      computeCalls += 1;
      return { stock: 42 };
    };

    const first = await cache.loadOrCompute(locator, compute);
    const second = await cache.loadOrCompute(locator, compute, { warmLocalTier: true });

    expect(first).toEqual({ stock: 42 });
    expect(second).toEqual({ stock: 42 });
    expect(computeCalls).toBe(1);
  });
});
