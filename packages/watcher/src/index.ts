import { RedisBroadcaster, RedisRemoteStore, TwoTierCache } from "cache-coherence";
import { createPromMetricsRecorder } from "cache-coherence/metrics";
import { MongoClient, type Collection, type ChangeStreamOptions, type Db, type Document } from "mongodb";
import { Counter, Registry } from "prom-client";
import { Redis } from "ioredis";
import {
  startChangeStreamConsumer,
  type ChangeStreamConsumerHandle,
  type ChangeStreamLike,
  type WatchableCollection,
} from "./changeStreamConsumer.js";
import { resolveCollections, startDiscoveryPolling, type RegistryCollectionLike } from "./discovery.js";
import { createHttpServer } from "./httpServer.js";
import { MongoResumeTokenStore, type ResumeTokenCollectionLike } from "./resumeTokenStore.js";
import { silentLogger, type CollectionConfig, type WatcherConfig } from "./types.js";

const REGISTRY_COLLECTION = "__cache_coherence_registry__";
const RESUME_TOKEN_COLLECTION = "__cache_coherence_resume_tokens__";

/**
 * Adapts the mongodb driver's real Collection to the narrow, framework-free
 * WatchableCollection shape changeStreamConsumer.ts tests against. When
 * opening fresh (no persisted resume token), captures a server timestamp
 * via a `ping` *before* calling `.watch()` and passes it as
 * `startAtOperationTime` — the stream will then replay from that exact
 * point once its cursor actually establishes, so the inherent latency of
 * that establishment can never cause a write to be silently missed.
 */
function toWatchable(db: Db, collection: Collection): WatchableCollection {
  return {
    async watch(pipeline, options) {
      const watchOptions = { ...options };
      if (watchOptions.resumeAfter === undefined) {
        const { operationTime } = await db.command({ ping: 1 });
        watchOptions.startAtOperationTime = operationTime;
      }
      const stream = collection.watch(pipeline as Document[], watchOptions as ChangeStreamOptions);
      return stream as unknown as ChangeStreamLike;
    },
  };
}

export interface WatcherHandle {
  close(): Promise<void>;
}

export interface StartWatcherOptions {
  /** Port for the /health and /metrics HTTP server. Omit to skip starting it (e.g. embedded use). */
  httpPort?: number;
}

/**
 * Starts the standalone watcher: discovers which collections to watch (see
 * discovery.ts), opens a change-stream consumer per collection, and serves
 * /health + /metrics. Every consumer's TwoTierCache is built from the same
 * Redis deployment and namespace an app process would use, so the key each
 * one computes for a given document lines up exactly — that's what lets an
 * out-of-band write get evicted from an app instance's cache at all.
 */
export async function startWatcher(config: WatcherConfig, options: StartWatcherOptions = {}): Promise<WatcherHandle> {
  const logger = config.logger ?? silentLogger;
  const broadcast = config.broadcast ?? true;

  const mongoClient = new MongoClient(config.mongoUri);
  await mongoClient.connect();
  const db = config.dbName ? mongoClient.db(config.dbName) : mongoClient.db();

  const redisClient = new Redis(config.redisUrl);
  const redisSubscriberClient = new Redis(config.redisUrl);

  const metricsRegistry = new Registry();
  const metrics = createPromMetricsRecorder(metricsRegistry);
  const resumeTokenInvalidCounter = new Counter({
    name: "cache_coherence_watcher_resume_token_invalid_total",
    help: "Times a persisted resume token was dropped because the oplog had rolled past it (ChangeStreamHistoryLost).",
    labelNames: ["collection"],
    registers: [metricsRegistry],
  });

  const registryCollection = db.collection(REGISTRY_COLLECTION) as unknown as RegistryCollectionLike;
  const resumeTokenStore = new MongoResumeTokenStore(
    db.collection(RESUME_TOKEN_COLLECTION) as unknown as ResumeTokenCollectionLike
  );

  const consumers = new Map<string, ChangeStreamConsumerHandle>();

  async function ensureConsumer(collection: CollectionConfig): Promise<void> {
    if (consumers.has(collection.name)) return;

    const cache = new TwoTierCache({
      namespace: collection.namespace ?? config.defaultNamespace,
      remote: new RedisRemoteStore(redisClient),
      broadcaster: new RedisBroadcaster({ subscriber: redisSubscriberClient, publisher: redisClient }),
      metrics,
      logger,
    });
    await cache.whenReady();

    const handle = await startChangeStreamConsumer({
      collectionName: collection.name,
      watchable: toWatchable(db, db.collection(collection.name)),
      cache,
      resumeTokenStore,
      broadcast,
      logger,
      onResumeTokenInvalid: () => resumeTokenInvalidCounter.inc({ collection: collection.name }),
    });
    consumers.set(collection.name, handle);
    logger.debug(`watching collection "${collection.name}"`, { namespace: collection.namespace ?? config.defaultNamespace });
  }

  // Resolved and awaited up front so startWatcher() doesn't return until every
  // initially-known collection's change stream is actually open — otherwise a
  // caller that writes immediately after startWatcher() resolves could write
  // before the cursor exists and have the event missed entirely, since a
  // fresh stream with no resume token starts consuming from "now".
  const initialCollections = await resolveCollections(config, registryCollection);
  await Promise.all(initialCollections.map(ensureConsumer));

  const discovery = startDiscoveryPolling({
    config,
    registry: registryCollection,
    onUpdate: (collections) => {
      for (const collection of collections) void ensureConsumer(collection);
    },
  });

  const httpServer = createHttpServer({
    getHealth: () => ({ status: "ok", streamsOpen: consumers.size }),
    registry: metricsRegistry,
  });
  const server = options.httpPort !== undefined ? httpServer.listen(options.httpPort) : undefined;

  return {
    async close(): Promise<void> {
      discovery.stop();
      await Promise.all([...consumers.values()].map((c) => c.close()));
      await resumeTokenStore.flush();
      if (server) await new Promise((resolve) => server.close(() => resolve(undefined)));
      redisClient.disconnect();
      redisSubscriberClient.disconnect();
      await mongoClient.close();
    },
  };
}

export type { WatcherConfig, CollectionConfig, Logger } from "./types.js";
export { silentLogger } from "./types.js";
