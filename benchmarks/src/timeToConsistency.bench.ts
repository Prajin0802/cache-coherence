/**
 * Quantifies the watcher's core claim: after a write that never touches the
 * app's own cache (a raw MongoClient write, not going through this app's
 * Model), how long until the cache stops serving the stale value?
 *
 * With the watcher off, nothing ever invalidates that entry - it only
 * clears on TTL expiry, well outside this benchmark's poll window. With the
 * watcher on, its change-stream consumer should evict it within about one
 * change-stream poll cycle.
 *
 * Spins an ephemeral single-node Mongo replica set and requires a Redis
 * instance reachable at REDIS_URL (default localhost:6379).
 */
import { Redis } from "ioredis";
import { MongoClient, type Collection } from "mongodb";
import { RedisBroadcaster, RedisRemoteStore, TwoTierCache } from "cache-coherence";
import { startWatcher, type WatcherHandle } from "cache-coherence-watcher";
import { summarize, type LatencyStats } from "./stats.js";
import { writeResult } from "./resultsWriter.js";
import { startTestReplSet, type TestReplSet } from "./testReplSet.js";

const WITH_WATCHER_RUNS = Number(process.env.BENCH_WATCHER_RUNS ?? 30);
const WITHOUT_WATCHER_RUNS = Number(process.env.BENCH_NO_WATCHER_RUNS ?? 10);
const POLL_INTERVAL_MS = Number(process.env.BENCH_POLL_INTERVAL_MS ?? 5);
const NO_WATCHER_TIMEOUT_MS = Number(process.env.BENCH_NO_WATCHER_TIMEOUT_MS ?? 500);
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const COLLECTION = "items";
const NAMESPACE = "ttc-bench";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls the cache for `locator` until it no longer returns `staleValue`. Returns elapsed ms since the raw write, or null if it never converged within timeoutMs. */
async function pollUntilInvalidated(
  cache: TwoTierCache,
  locator: { scope: string; id: string },
  staleValue: string,
  timeoutMs: number,
): Promise<number | null> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    const value = await cache.lookup(locator);
    if (value !== staleValue) return performance.now() - start;
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

interface BenchDoc {
  _id: string;
  stock: number;
}

async function runScenario(
  cache: TwoTierCache,
  rawCollection: Collection<BenchDoc>,
  runs: number,
  timeoutMs: number,
  idPrefix: string,
): Promise<{ samples: number[]; timeouts: number }> {
  const samples: number[] = [];
  let timeouts = 0;

  for (let i = 0; i < runs; i++) {
    const docId = `${idPrefix}-${i}`;
    const locator = { scope: COLLECTION, id: docId };
    const staleValue = JSON.stringify({ _id: docId, stock: 1 });

    await rawCollection.insertOne({ _id: docId, stock: 1 });
    await cache.store(locator, staleValue, { onlyIfAbsent: false, warmLocalTier: true });

    // out-of-band write: a raw MongoClient update, not going through this
    // app's cache at all - the exact scenario an in-process hook can't catch
    await rawCollection.updateOne({ _id: docId }, { $set: { stock: 2 } });

    const elapsed = await pollUntilInvalidated(cache, locator, staleValue, timeoutMs);
    if (elapsed === null) timeouts++;
    else samples.push(elapsed);
  }

  return { samples, timeouts };
}

async function main(): Promise<void> {
  let replSet: TestReplSet | undefined;
  let mongoClient: MongoClient | undefined;
  let redisClient: Redis | undefined;
  let subscriberClient: Redis | undefined;
  let watcherHandle: WatcherHandle | undefined;

  try {
    replSet = await startTestReplSet();
    mongoClient = new MongoClient(replSet.uri);
    await mongoClient.connect();
    const db = mongoClient.db("bench");
    const rawCollection = db.collection<BenchDoc>(COLLECTION);

    redisClient = new Redis(REDIS_URL);
    subscriberClient = new Redis(REDIS_URL);
    const cache = new TwoTierCache({
      namespace: NAMESPACE,
      remote: new RedisRemoteStore(redisClient),
      // the watcher only evicts its own (remote) copy of a key directly - an
      // app instance's own in-process local tier only ever hears about that
      // via this pub/sub broadcast, exactly as it would cross-process
      broadcaster: new RedisBroadcaster({ subscriber: subscriberClient, publisher: redisClient }),
      // long TTL so the "watcher off" scenario genuinely never converges
      // within this benchmark's poll window - only the watcher does
      defaultTtlSeconds: 300,
      localTtlSeconds: 300,
    });
    await cache.whenReady();

    console.log(
      `timeToConsistency: watcherRuns=${WITH_WATCHER_RUNS} noWatcherRuns=${WITHOUT_WATCHER_RUNS} ` +
        `noWatcherTimeout=${NO_WATCHER_TIMEOUT_MS}ms`,
    );

    // --- watcher off ---
    const withoutWatcher = await runScenario(
      cache,
      rawCollection,
      WITHOUT_WATCHER_RUNS,
      NO_WATCHER_TIMEOUT_MS,
      "off",
    );
    console.log(
      `watcher off: ${WITHOUT_WATCHER_RUNS - withoutWatcher.timeouts}/${WITHOUT_WATCHER_RUNS} converged ` +
        `within ${NO_WATCHER_TIMEOUT_MS}ms (expected 0 - nothing invalidates an out-of-band write)`,
    );

    // --- watcher on ---
    watcherHandle = await startWatcher({
      mongoUri: replSet.uri,
      dbName: "bench",
      redisUrl: REDIS_URL,
      defaultNamespace: NAMESPACE,
      collections: [{ name: COLLECTION }],
      broadcast: true, // required so the watcher's eviction reaches the app cache's local tier, not just Redis
    });

    const withWatcher = await runScenario(
      cache,
      rawCollection,
      WITH_WATCHER_RUNS,
      NO_WATCHER_TIMEOUT_MS * 10,
      "on",
    );
    const withWatcherStats: LatencyStats | null =
      withWatcher.samples.length > 0 ? summarize(withWatcher.samples) : null;

    if (withWatcherStats) {
      console.log(
        `watcher on: p50=${withWatcherStats.p50Ms.toFixed(1)}ms p95=${withWatcherStats.p95Ms.toFixed(1)}ms ` +
          `p99=${withWatcherStats.p99Ms.toFixed(1)}ms max=${withWatcherStats.maxMs.toFixed(1)}ms ` +
          `(${withWatcher.timeouts}/${WITH_WATCHER_RUNS} never converged)`,
      );
    } else {
      console.log(`watcher on: 0/${WITH_WATCHER_RUNS} converged (unexpected - check watcher setup)`);
    }

    await writeResult("timeToConsistency", {
      withWatcherRuns: WITH_WATCHER_RUNS,
      withoutWatcherRuns: WITHOUT_WATCHER_RUNS,
      noWatcherTimeoutMs: NO_WATCHER_TIMEOUT_MS,
      watcherOff: {
        convergedWithinTimeout: WITHOUT_WATCHER_RUNS - withoutWatcher.timeouts,
        totalRuns: WITHOUT_WATCHER_RUNS,
      },
      watcherOn: {
        stats: withWatcherStats,
        timeouts: withWatcher.timeouts,
      },
    });
  } finally {
    if (watcherHandle) await watcherHandle.close();
    if (redisClient) {
      try {
        const keys = await redisClient.keys(`${NAMESPACE}/*`);
        if (keys.length > 0) await redisClient.del(...keys);
      } catch (err) {
        console.error("redis cleanup failed", err);
      }
      await redisClient.quit();
    }
    if (subscriberClient) await subscriberClient.quit();
    if (mongoClient) await mongoClient.close();
    if (replSet) await replSet.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
