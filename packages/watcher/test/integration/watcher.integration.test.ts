import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { RedisBroadcaster, RedisRemoteStore, TwoTierCache, type CacheLocator } from "cache-coherence";
import { METRIC_NAMES } from "cache-coherence/metrics";
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWatcher } from "../../src/index.js";
import type { WatcherConfig } from "../../src/types.js";
import { startTestReplSet, type TestReplSet } from "./testReplSet.js";

const REDIS_PORT = 16399;
const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;

let replSet: TestReplSet;
let mongoUri: string;
let redisProcess: ChildProcessWithoutNullStreams;

function startRedis(): Promise<void> {
  return new Promise((resolve, reject) => {
    redisProcess = spawn("redis-server", ["--port", String(REDIS_PORT), "--save", "", "--appendonly", "no"]);
    const onData = (data: Buffer) => {
      if (data.toString().includes("Ready to accept connections")) {
        redisProcess.stdout.off("data", onData);
        resolve();
      }
    };
    redisProcess.stdout.on("data", onData);
    redisProcess.once("error", reject);
  });
}

function stopRedis(): Promise<void> {
  return new Promise((resolve) => {
    redisProcess.once("exit", () => resolve());
    redisProcess.kill();
  });
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

function makeAppCache(namespace: string): TwoTierCache {
  const remoteClient = new Redis(REDIS_URL);
  const subscriberClient = new Redis(REDIS_URL);
  return new TwoTierCache({
    namespace,
    remote: new RedisRemoteStore(remoteClient),
    broadcaster: new RedisBroadcaster({ subscriber: subscriberClient, publisher: remoteClient }),
  });
}

beforeAll(async () => {
  replSet = await startTestReplSet();
  mongoUri = replSet.uri;
  await startRedis();
}, 60000);

afterAll(async () => {
  await replSet.stop();
  await stopRedis();
});

describe("watcher against a real Mongo replica set + Redis", () => {
  it("evicts the app cache's entry when a raw MongoClient write happens outside the app's own model — the signature scenario", async () => {
    const namespace = "sig-test";
    const collectionName = "products";
    const mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    const db = mongoClient.db("cc_test_signature");
    const insertResult = await db.collection(collectionName).insertOne({ name: "Widget", stock: 5 });
    const docId = insertResult.insertedId;

    const appCache = makeAppCache(namespace);
    await appCache.whenReady();
    const locator: CacheLocator = { scope: collectionName, id: docId.toString() };
    await appCache.store(locator, JSON.stringify({ stock: 5 }), { warmLocalTier: true });
    expect(await appCache.lookup(locator)).toBe(JSON.stringify({ stock: 5 }));

    const config: WatcherConfig = {
      mongoUri,
      dbName: "cc_test_signature",
      redisUrl: REDIS_URL,
      defaultNamespace: namespace,
      collections: [{ name: collectionName }],
      broadcast: true,
    };
    const handle = await startWatcher(config);

    // a raw driver write — no Mongoose model, no in-process hook of any kind involved
    await db.collection(collectionName).updateOne({ _id: docId }, { $set: { stock: 999 } });

    await waitUntil(async () => (await appCache.lookup(locator)) === null, 10000);

    await handle.close();
    await mongoClient.close();
  }, 30000);

  it("invalidates every affected document's cache entry for an updateMany filtered by a non-_id field", async () => {
    const namespace = "bulk-test";
    const collectionName = "widgets";
    const mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    const db = mongoClient.db("cc_test_bulk");
    const insertResult = await db.collection(collectionName).insertMany([
      { name: "a", category: "sale", stock: 1 },
      { name: "b", category: "sale", stock: 2 },
      { name: "c", category: "other", stock: 3 },
    ]);
    const ids = Object.values(insertResult.insertedIds);

    const appCache = makeAppCache(namespace);
    await appCache.whenReady();
    const locators: CacheLocator[] = ids.map((id) => ({ scope: collectionName, id: id.toString() }));
    for (const locator of locators) {
      await appCache.store(locator, "cached", { warmLocalTier: true });
    }

    const config: WatcherConfig = {
      mongoUri,
      dbName: "cc_test_bulk",
      redisUrl: REDIS_URL,
      defaultNamespace: namespace,
      collections: [{ name: collectionName }],
      broadcast: true,
    };
    const handle = await startWatcher(config);

    // no _id in this filter — exactly the write shape the in-process hook can't resolve to a document id
    await db.collection(collectionName).updateMany({ category: "sale" }, { $set: { stock: 0 } });

    await waitUntil(async () => {
      const [saleA, saleB] = await Promise.all([appCache.lookup(locators[0]!), appCache.lookup(locators[1]!)]);
      return saleA === null && saleB === null;
    }, 10000);

    expect(await appCache.lookup(locators[2]!)).toBe("cached"); // untouched by the filter, never evicted

    await handle.close();
    await mongoClient.close();
  }, 30000);

  it("catches a write made while the watcher was down, once restarted with the persisted resume token", async () => {
    const namespace = "resume-test";
    const collectionName = "orders";
    const mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    const db = mongoClient.db("cc_test_resume");
    const insert1 = await db.collection(collectionName).insertOne({ name: "order-1", status: "pending" });
    const insert2 = await db.collection(collectionName).insertOne({ name: "order-2", status: "pending" });

    const appCache = makeAppCache(namespace);
    await appCache.whenReady();
    const locator1: CacheLocator = { scope: collectionName, id: insert1.insertedId.toString() };
    const locator2: CacheLocator = { scope: collectionName, id: insert2.insertedId.toString() };
    await appCache.store(locator1, "cached-1", { warmLocalTier: true });
    await appCache.store(locator2, "cached-2", { warmLocalTier: true });

    const config: WatcherConfig = {
      mongoUri,
      dbName: "cc_test_resume",
      redisUrl: REDIS_URL,
      defaultNamespace: namespace,
      collections: [{ name: collectionName }],
      broadcast: true,
    };

    const handle1 = await startWatcher(config);
    await db.collection(collectionName).updateOne({ _id: insert1.insertedId }, { $set: { status: "shipped" } });
    await waitUntil(async () => (await appCache.lookup(locator1)) === null, 10000);
    await handle1.close(); // flushes the resume token to Mongo

    // the "down window": a write with no watcher process running at all
    await db.collection(collectionName).updateOne({ _id: insert2.insertedId }, { $set: { status: "shipped" } });
    expect(await appCache.lookup(locator2)).toBe("cached-2"); // nothing caught it yet

    const handle2 = await startWatcher(config); // resumes from the token persisted by handle1
    await waitUntil(async () => (await appCache.lookup(locator2)) === null, 10000);

    await handle2.close();
    await mongoClient.close();
  }, 30000);

  it("/metrics exposes every core metric plus the watcher's resume-token-invalid counter — no dead metrics", async () => {
    const namespace = "metrics-test";
    const collectionName = "gadgets";
    const httpPort = 18100;
    const config: WatcherConfig = {
      mongoUri,
      dbName: "cc_test_metrics",
      redisUrl: REDIS_URL,
      defaultNamespace: namespace,
      collections: [{ name: collectionName }],
      broadcast: true,
    };
    const handle = await startWatcher(config, { httpPort });

    const mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    const db = mongoClient.db("cc_test_metrics");
    const insertResult = await db.collection(collectionName).insertOne({ name: "gadget", stock: 1 });
    await db.collection(collectionName).updateOne({ _id: insertResult.insertedId }, { $set: { stock: 0 } });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const res = await fetch(`http://127.0.0.1:${httpPort}/metrics`);
    const body = await res.text();

    for (const name of METRIC_NAMES) {
      expect(body, `metric "${name}" missing from /metrics`).toContain(name);
    }
    expect(body).toContain("cache_coherence_watcher_resume_token_invalid_total");

    await handle.close();
    await mongoClient.close();
  }, 30000);
});
