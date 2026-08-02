/**
 * Quantifies the value of the pub/sub broadcast layer: after one instance
 * evicts a key, how long does a second instance keep serving its own
 * stale local-tier copy before it notices? With broadcast on, the answer
 * should be one Redis pub/sub round trip. With broadcast off, the local
 * copy is only ever cleared by TTL expiry - the whole gap this layer exists
 * to close.
 *
 * Requires a Redis instance reachable at REDIS_URL (default localhost:6379).
 */
import { Redis } from "ioredis";
import { RedisBroadcaster, RedisRemoteStore, TwoTierCache } from "cache-coherence";
import { summarize, type LatencyStats } from "./stats.js";
import { writeResult } from "./resultsWriter.js";

const BROADCAST_RUNS = Number(process.env.BENCH_BROADCAST_RUNS ?? 50);
const NO_BROADCAST_RUNS = Number(process.env.BENCH_NO_BROADCAST_RUNS ?? 10);
const POLL_INTERVAL_MS = Number(process.env.BENCH_POLL_INTERVAL_MS ?? 2);
const NO_BROADCAST_TIMEOUT_MS = Number(process.env.BENCH_NO_BROADCAST_TIMEOUT_MS ?? 300);
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls cacheB until its view of `locator` stops being a local-tier hit. Returns elapsed ms, or null if it never converged within timeoutMs. */
async function pollUntilNotLocal(
  cacheB: TwoTierCache,
  locator: { scope: string; id: string },
  timeoutMs: number,
): Promise<number | null> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    const { tier } = await cacheB.lookupWithTier(locator);
    if (tier !== "local") return performance.now() - start;
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

async function main(): Promise<void> {
  const remoteClient = new Redis(REDIS_URL);
  const publisherClient = new Redis(REDIS_URL);
  const subscriberA = new Redis(REDIS_URL);
  const subscriberB = new Redis(REDIS_URL);
  const namespace = `broadcast-bench-${Date.now()}`;

  const makeCache = (subscriber: Redis, withBroadcast: boolean) =>
    new TwoTierCache({
      namespace,
      remote: new RedisRemoteStore(remoteClient),
      broadcaster: withBroadcast
        ? new RedisBroadcaster({ subscriber, publisher: publisherClient })
        : undefined,
      localCapacity: 10_000,
      localTtlSeconds: 300,
      defaultTtlSeconds: 300,
    });

  try {
    console.log(
      `broadcastLatency: broadcastRuns=${BROADCAST_RUNS} noBroadcastRuns=${NO_BROADCAST_RUNS} ` +
        `noBroadcastTimeout=${NO_BROADCAST_TIMEOUT_MS}ms`,
    );

    // --- broadcast on: writer evicts+announces, reader should converge fast ---
    const cacheAOn = makeCache(subscriberA, true);
    const cacheBOn = makeCache(subscriberB, true);
    await Promise.all([cacheAOn.whenReady(), cacheBOn.whenReady()]);

    const broadcastSamples: number[] = [];
    let broadcastTimeouts = 0;
    for (let i = 0; i < BROADCAST_RUNS; i++) {
      const locator = { scope: "bench", id: `on-${i}` };
      await cacheAOn.store(locator, "v1", { onlyIfAbsent: false, warmLocalTier: true });
      await cacheBOn.lookup(locator); // promotes v1 into cacheB's local tier

      await cacheAOn.evict(locator, { announce: true });
      const elapsed = await pollUntilNotLocal(cacheBOn, locator, NO_BROADCAST_TIMEOUT_MS * 5);
      if (elapsed === null) broadcastTimeouts++;
      else broadcastSamples.push(elapsed);
    }

    // --- broadcast off: writer evicts locally/remotely but never announces ---
    const cacheAOff = makeCache(subscriberA, false);
    const cacheBOff = makeCache(subscriberB, false);

    let noBroadcastConverged = 0;
    for (let i = 0; i < NO_BROADCAST_RUNS; i++) {
      const locator = { scope: "bench", id: `off-${i}` };
      await cacheAOff.store(locator, "v1", { onlyIfAbsent: false, warmLocalTier: true });
      await cacheBOff.lookup(locator);

      await cacheAOff.evict(locator, { announce: true }); // announce is a no-op: no broadcaster wired
      const elapsed = await pollUntilNotLocal(cacheBOff, locator, NO_BROADCAST_TIMEOUT_MS);
      if (elapsed !== null) noBroadcastConverged++;
    }

    const broadcastStats: LatencyStats | null = broadcastSamples.length > 0 ? summarize(broadcastSamples) : null;

    if (broadcastStats) {
      console.log(
        `broadcast on: p50=${broadcastStats.p50Ms.toFixed(2)}ms p95=${broadcastStats.p95Ms.toFixed(2)}ms ` +
          `p99=${broadcastStats.p99Ms.toFixed(2)}ms max=${broadcastStats.maxMs.toFixed(2)}ms ` +
          `(${broadcastTimeouts}/${BROADCAST_RUNS} never converged)`,
      );
    } else {
      console.log(`broadcast on: 0/${BROADCAST_RUNS} converged (unexpected - check Redis pub/sub)`);
    }
    console.log(
      `broadcast off: ${noBroadcastConverged}/${NO_BROADCAST_RUNS} converged within ` +
        `${NO_BROADCAST_TIMEOUT_MS}ms (expected 0 - only TTL expiry clears a stale local copy)`,
    );

    await writeResult("broadcastLatency", {
      broadcastRuns: BROADCAST_RUNS,
      noBroadcastRuns: NO_BROADCAST_RUNS,
      noBroadcastTimeoutMs: NO_BROADCAST_TIMEOUT_MS,
      broadcastOn: {
        stats: broadcastStats,
        timeouts: broadcastTimeouts,
      },
      broadcastOff: {
        convergedWithinTimeout: noBroadcastConverged,
        totalRuns: NO_BROADCAST_RUNS,
      },
    });
  } finally {
    try {
      const keys = await remoteClient.keys(`${namespace}/*`);
      if (keys.length > 0) await remoteClient.del(...keys);
    } catch (err) {
      console.error("redis cleanup failed", err);
    }
    await Promise.all([
      remoteClient.quit(),
      publisherClient.quit(),
      subscriberA.quit(),
      subscriberB.quit(),
    ]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
