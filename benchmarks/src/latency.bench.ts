/**
 * Quantifies cache-coherence's second headline claim: how much read latency
 * a cache hit saves versus going to the origin (MongoDB) on every read.
 *
 * Spins an ephemeral single-node Mongo replica set and requires a Redis
 * instance reachable at REDIS_URL (default localhost:6379).
 */
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import { RedisRemoteStore, TwoTierCache } from "cache-coherence";
import { ZipfianGenerator } from "./zipfian.js";
import { summarize, type LatencyStats } from "./stats.js";
import { writeResult } from "./resultsWriter.js";
import { startTestReplSet } from "./testReplSet.js";

const KEYSPACE = Number(process.env.BENCH_KEYSPACE ?? 2_000);
const THETA = Number(process.env.BENCH_THETA ?? 0.99);
const WARMUP_REQUESTS = Number(process.env.BENCH_WARMUP ?? 3_000);
const MEASURED_REQUESTS = Number(process.env.BENCH_REQUESTS ?? 5_000);
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}

async function main(): Promise<void> {
  const replSet = await startTestReplSet();
  const mongoClient = new MongoClient(replSet.uri);
  await mongoClient.connect();
  const collection = mongoClient.db("bench").collection<{ _id: number; payload: string }>("items");

  await collection.insertMany(
    Array.from({ length: KEYSPACE }, (_, id) => ({ _id: id, payload: `value-for-${id}`.repeat(20) })),
  );

  const redisClient = new Redis(REDIS_URL);
  const namespace = `latency-bench-${Date.now()}`;
  const cache = new TwoTierCache({
    namespace,
    remote: new RedisRemoteStore(redisClient),
    localCapacity: KEYSPACE,
    localTtlSeconds: 300,
    defaultTtlSeconds: 300,
  });

  const loadFromOrigin = async (id: number): Promise<string> => {
    const doc = await collection.findOne({ _id: id });
    return JSON.stringify(doc);
  };

  try {
    console.log(
      `latency: keyspace=${KEYSPACE} theta=${THETA} warmup=${WARMUP_REQUESTS} measured=${MEASURED_REQUESTS}`,
    );

    // --- uncached baseline: every read goes straight to Mongo ---
    const uncachedGen = new ZipfianGenerator({ n: KEYSPACE, theta: THETA, seed: 1 });
    const uncachedSamples: number[] = [];
    for (let i = 0; i < MEASURED_REQUESTS; i++) {
      const { ms } = await timed(() => loadFromOrigin(uncachedGen.next()));
      uncachedSamples.push(ms);
    }

    // --- cached, warm: fills the cache first so measured reads land as local hits ---
    const warmupGen = new ZipfianGenerator({ n: KEYSPACE, theta: THETA, seed: 2 });
    for (let i = 0; i < WARMUP_REQUESTS; i++) {
      const id = warmupGen.next();
      await cache.loadOrCompute({ scope: "bench", id: String(id) }, () => loadFromOrigin(id), {
        warmLocalTier: true,
      });
    }
    const cachedGen = new ZipfianGenerator({ n: KEYSPACE, theta: THETA, seed: 3 });
    const cachedSamples: number[] = [];
    for (let i = 0; i < MEASURED_REQUESTS; i++) {
      const id = cachedGen.next();
      const { ms } = await timed(() =>
        cache.loadOrCompute({ scope: "bench", id: String(id) }, () => loadFromOrigin(id), {
          warmLocalTier: true,
        }),
      );
      cachedSamples.push(ms);
    }

    // --- cached, remote-tier only: each iteration evicts (clearing both
    // tiers, including any local promotion from the previous iteration's
    // lookup) then restocks the remote tier only, so the measured lookup is
    // always a local-miss + remote-hit — isolating the Redis round trip's
    // cost from the origin's ---
    const remoteGen = new ZipfianGenerator({ n: KEYSPACE, theta: THETA, seed: 4 });
    const remoteTierSamples: number[] = [];
    for (let i = 0; i < MEASURED_REQUESTS; i++) {
      const id = remoteGen.next();
      const locator = { scope: "bench", id: String(id) };
      await cache.evict(locator);
      await cache.store(locator, await loadFromOrigin(id), { onlyIfAbsent: false, warmLocalTier: false });
      const { ms } = await timed(() => cache.lookup(locator));
      remoteTierSamples.push(ms);
    }

    const results: Record<string, LatencyStats> = {
      uncachedOrigin: summarize(uncachedSamples),
      cachedLocalHit: summarize(cachedSamples),
      cachedRemoteHit: summarize(remoteTierSamples),
    };

    for (const [label, stats] of Object.entries(results)) {
      console.log(
        `${label}: p50=${stats.p50Ms.toFixed(3)}ms p95=${stats.p95Ms.toFixed(3)}ms ` +
          `p99=${stats.p99Ms.toFixed(3)}ms mean=${stats.meanMs.toFixed(3)}ms`,
      );
    }
    const speedup = results.uncachedOrigin!.p50Ms / results.cachedLocalHit!.p50Ms;
    console.log(`local-hit speedup over origin (p50): ${speedup.toFixed(1)}x`);

    await writeResult("latency", {
      keyspace: KEYSPACE,
      theta: THETA,
      warmupRequests: WARMUP_REQUESTS,
      measuredRequests: MEASURED_REQUESTS,
      results,
      localHitSpeedupP50: speedup,
    });
  } finally {
    try {
      const keys = await redisClient.keys(`${namespace}/*`);
      if (keys.length > 0) await redisClient.del(...keys);
    } catch (err) {
      console.error("redis cleanup failed", err);
    }
    await redisClient.quit();
    await mongoClient.close();
    await replSet.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
