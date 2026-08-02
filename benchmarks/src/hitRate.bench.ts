// Headline number #1: under realistic (Zipfian) access skew, what fraction
// of reads actually get served from cache instead of falling through?
// Needs Redis at REDIS_URL (default localhost:6379).
import { Redis } from "ioredis";
import { RedisRemoteStore, TwoTierCache, noopMetrics } from "cache-coherence";
import type { MetricsRecorder } from "cache-coherence";
import { ZipfianGenerator } from "./zipfian.js";
import { writeResult } from "./resultsWriter.js";

const KEYSPACE = Number(process.env.BENCH_KEYSPACE ?? 10_000);
const THETA = Number(process.env.BENCH_THETA ?? 0.99);
const WARMUP_REQUESTS = Number(process.env.BENCH_WARMUP ?? 20_000);
const MEASURED_REQUESTS = Number(process.env.BENCH_REQUESTS ?? 100_000);
const LOCAL_CAPACITY = Number(process.env.BENCH_LOCAL_CAPACITY ?? 1_000);
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

interface Counts {
  "local-hit": number;
  "local-miss": number;
  "remote-hit": number;
  "remote-miss": number;
}

function countingMetrics(counts: Counts): MetricsRecorder {
  return {
    ...noopMetrics,
    recordLookup(outcome) {
      counts[outcome]++;
    },
  };
}

/** Fake origin - deterministic value per key, no real backing store needed for a hit-rate measurement. */
async function loadFromOrigin(key: number): Promise<string> {
  return JSON.stringify({ key, payload: `value-for-${key}` });
}

async function runPhase(
  cache: TwoTierCache,
  gen: ZipfianGenerator,
  requests: number,
): Promise<void> {
  for (let i = 0; i < requests; i++) {
    const id = String(gen.next());
    await cache.loadOrCompute(
      { scope: "bench", id },
      () => loadFromOrigin(Number(id)),
      { warmLocalTier: true },
    );
  }
}

async function main(): Promise<void> {
  const client = new Redis(REDIS_URL);
  const namespace = `hitrate-bench-${Date.now()}`;
  const counts: Counts = { "local-hit": 0, "local-miss": 0, "remote-hit": 0, "remote-miss": 0 };

  const cache = new TwoTierCache({
    namespace,
    remote: new RedisRemoteStore(client),
    metrics: countingMetrics(counts),
    localCapacity: LOCAL_CAPACITY,
    localTtlSeconds: 300,
    defaultTtlSeconds: 300,
  });

  try {
    console.log(
      `hitRate: keyspace=${KEYSPACE} theta=${THETA} localCapacity=${LOCAL_CAPACITY} ` +
        `warmup=${WARMUP_REQUESTS} measured=${MEASURED_REQUESTS}`,
    );

    // warmup fills the cache - none of this counts toward the reported
    // rate, which should reflect steady state, not a cold start
    const warmupGen = new ZipfianGenerator({ n: KEYSPACE, theta: THETA, seed: 1 });
    await runPhase(cache, warmupGen, WARMUP_REQUESTS);
    counts["local-hit"] = 0;
    counts["local-miss"] = 0;
    counts["remote-hit"] = 0;
    counts["remote-miss"] = 0;

    const measuredGen = new ZipfianGenerator({ n: KEYSPACE, theta: THETA, seed: 2 });
    const start = performance.now();
    await runPhase(cache, measuredGen, MEASURED_REQUESTS);
    const elapsedMs = performance.now() - start;

    const total = counts["local-hit"] + counts["local-miss"] + counts["remote-hit"] + counts["remote-miss"];
    const hits = counts["local-hit"] + counts["remote-hit"];
    const hitRate = hits / total;

    console.log(`hit rate: ${(hitRate * 100).toFixed(2)}%`);
    console.log(
      `  local-hit=${counts["local-hit"]} remote-hit=${counts["remote-hit"]} ` +
        `remote-miss=${counts["remote-miss"]}`,
    );
    console.log(`throughput: ${(MEASURED_REQUESTS / (elapsedMs / 1000)).toFixed(0)} req/s`);

    await writeResult("hitRate", {
      keyspace: KEYSPACE,
      theta: THETA,
      localCapacity: LOCAL_CAPACITY,
      warmupRequests: WARMUP_REQUESTS,
      measuredRequests: MEASURED_REQUESTS,
      counts,
      hitRate,
      elapsedMs,
      requestsPerSecond: MEASURED_REQUESTS / (elapsedMs / 1000),
    });
  } finally {
    // best-effort cleanup of this run's keys - don't let a scan failure mask the result
    try {
      const keys = await client.keys(`${namespace}/*`);
      if (keys.length > 0) await client.del(...keys);
    } catch (err) {
      console.error("cleanup failed", err);
    }
    await client.quit();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
