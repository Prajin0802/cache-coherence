# cache-coherence

Structural cache invalidation for MongoDB/Mongoose: an ORM write hook that keeps a two-tier cache honest, plus an independent change-stream watcher process that catches writes the hook structurally cannot see — including ones that never touch your app's own model at all.

[![CI](https://github.com/Prajin0802/cache-coherence/actions/workflows/ci.yml/badge.svg)](https://github.com/Prajin0802/cache-coherence/actions/workflows/ci.yml)

## The problem

Most caching code looks like this:

```ts
async function updateProduct(id: string, changes: Partial<Product>) {
  await ProductModel.updateOne({ _id: id }, changes);
  await cache.invalidate(`product:${id}`); // <- easy to forget, easy to miss
}
```

`cache.invalidate()` is a discipline problem, not a structural guarantee. Miss one call site — a bulk admin script, a different service writing to the same database, a one-off `mongosh` write, a filter-based `updateMany` your invalidation code doesn't know how to key — and reads go silently stale with no error, no warning, just wrong data served with total confidence.

This library makes invalidation a property of the schema instead of a property of the call site:

```ts
attachCacheCoherence(ProductSchema, { cache, announceOnInvalidate: true });
```

Every write through `ProductModel` now evicts its own cache entry automatically. And because the hook still can't see writes that bypass the model entirely, a second, independent layer — a standalone MongoDB change-stream watcher — closes that gap by reading the oplog directly:

```bash
npx cache-coherence-watcher ./watcher-config.json
```

Either layer alone has a real blind spot. Together, they don't share one.

## Architecture

```mermaid
flowchart LR
    subgraph App instance 1
      A1M[Mongoose Model] -->|post hook| A1C[TwoTierCache]
    end
    subgraph App instance 2
      A2M[Mongoose Model] -->|post hook| A2C[TwoTierCache]
    end
    subgraph Watcher process
      W[changeStreamConsumer] --> WC[TwoTierCache]
    end
    Raw[Raw MongoClient write<br/>bypasses every model] -.-> Mongo[(MongoDB replica set)]
    A1M --> Mongo
    A2M --> Mongo
    Mongo -->|change stream| W

    A1C <-->|shared remote tier| Redis[(Redis)]
    A2C <-->|shared remote tier| Redis
    WC -->|evict + announce| Redis
    Redis -.->|pub/sub eviction| A1C
    Redis -.->|pub/sub eviction| A2C
```

Full technical breakdown — key namespacing, the change-stream pipeline, resume-token persistence and backoff, discovery, metrics — in [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Quickstart

```bash
npm install cache-coherence ioredis
```

```ts
import { RedisBroadcaster, RedisRemoteStore, TwoTierCache, attachCacheCoherence } from "cache-coherence";
import { Redis } from "ioredis";
import mongoose, { Schema } from "mongoose";

// Redis pub/sub needs a connection dedicated to subscribing - it can't
// also issue ordinary commands - so the remote store and broadcaster each
// need their own client.
const remoteClient = new Redis(process.env.REDIS_URL);
const subscriberClient = new Redis(process.env.REDIS_URL);

const cache = new TwoTierCache({
  namespace: "my-app",
  remote: new RedisRemoteStore(remoteClient),
  broadcaster: new RedisBroadcaster({ subscriber: subscriberClient, publisher: remoteClient }),
  defaultTtlSeconds: 300,
});

const ProductSchema = new Schema({ name: String, price: Number, stock: Number }, { collection: "products" });
attachCacheCoherence(ProductSchema, { cache, announceOnInvalidate: true });
export const ProductModel = mongoose.model("Product", ProductSchema);

// reads
const cached = await cache.lookup({ scope: "products", id: productId });
```

Then, as a separate process (standalone `npm install -g cache-coherence-watcher`, or embedded via `startWatcher()`):

```json
// watcher-config.json
{
  "mongoUri": "mongodb://localhost:27017/my-app?replicaSet=rs0",
  "dbName": "my-app",
  "redisUrl": "redis://localhost:6379",
  "defaultNamespace": "my-app",
  "collections": [{ "name": "products" }],
  "broadcast": true
}
```

```bash
npx cache-coherence-watcher ./watcher-config.json
```

Change streams require MongoDB to be running as a replica set (a single-node one is enough for local dev — see `examples/demo-app/docker-compose.yml` for a working `mongo:7 --replSet rs0` setup with the `rs.initiate()` init step it needs).

## The demo: watch the bug happen, then watch it get fixed

`examples/demo-app` is a small Product Inventory API with two identical instances sharing one Mongo + Redis. `scripts/raw-write.js` writes directly through the native MongoDB driver — no Mongoose, no app model, none of this app's own cache-coherence code in the call path at all. Every response carries an `X-Cache-Tier: local|remote|db` header, so staleness is visible directly in `curl -i` output, not just asserted.

Run it yourself: `cd examples/demo-app && ./scripts/run-demo-scenario.sh` (needs Docker). What it actually produced, captured verbatim from a real run — condensed to the response lines that matter:

```
=== Creating a product ===
product id: 6a6ef5f946026c0241e66a4e   (stock: 100)

=== Warming both instances' caches ===
instance 1: X-Cache-Tier: db       (first-ever read - real fetch)
instance 2: X-Cache-Tier: remote   (instance 1 already warmed the shared Redis tier)

=== Raw write, bypassing Mongoose entirely - watcher is still stopped ===
raw write: product 6a6ef5f946026c0241e66a4e stock -> 999

=== Both instances still serve the OLD value from their local cache - the bug, made visible ===
instance 1: X-Cache-Tier: local   {"stock":100,...}   <- WRONG. DB says 999.
instance 2: X-Cache-Tier: local   {"stock":100,...}   <- WRONG. DB says 999.

=== Starting the watcher ===

=== Same raw write again, watcher now running ===
raw write: product 6a6ef5f946026c0241e66a4e stock -> 42

=== First read after invalidation ===
instance 1: X-Cache-Tier: db       <- a real refetch happened; cache was correctly evicted

=== Second read ===
instance 1: X-Cache-Tier: local    <- re-cached
instance 2: X-Cache-Tier: remote   <- already agrees, via the watcher's broadcast, without its own re-fetch
```

That middle block — two live app instances both confidently serving `stock: 100` after the database already says `999` — is the entire failure mode this library exists to close structurally instead of by convention. The block after it is the same write, same instances, watcher running: correct within about a second, no code changed in the app itself.

## Benchmarks: real numbers, not claims

Full tables and a generated chart in [`BENCHMARKS.md`](BENCHMARKS.md), regenerated by `npm run bench` in `benchmarks/` against a real ephemeral MongoDB replica set and a real Redis instance — no mocks. Headline numbers from the current run:

| Claim | Result |
|---|---|
| Cache hit rate under Zipfian (hot-key) access | 76.0% |
| Local-tier hit vs. uncached origin read, p50 | ~80x faster |
| Cross-instance staleness, broadcast on | converges in ~3ms |
| Cross-instance staleness, broadcast off | never converges (TTL-bound only) |
| Time-to-consistency after an out-of-band write, watcher on | converges in ~6ms |
| Time-to-consistency after an out-of-band write, watcher off | never converges (TTL-bound only) |

## Known limitations, and what I'd do differently at larger scale

- **Custom cache keys aren't watcher-covered.** The watcher can only compute and evict the default `{ scope: collectionName, id: documentKey._id }` key. A `buildLocator` override that derives a different key (a query-shaped cache entry, say) needs its own manual invalidation — the watcher has no way to know a non-default key exists. A derived-key registration API would be the natural v2 feature here.
- **The Mongo-registry auto-discovery path is half-built.** The watcher's `discovery.ts` can poll a `__cache_coherence_registry__` collection and pick up newly-registered collections without a restart — the read side is implemented and tested. But nothing in `packages/core` currently writes to that collection; `registerCollection()` is an in-memory, same-process `Map`, despite its own doc comment implying otherwise. Every real usage today (the demo app, every test) uses explicit `collections` config. Wiring the plugin side to actually upsert into that collection is the next piece of work, not a design decision to leave as-is.
- **A long watcher outage still means a bounded-but-nonzero missed window.** Resume tokens are persisted and reconnection is automatic, but if the oplog rolls past a persisted token before the watcher comes back (`ChangeStreamHistoryLost`), the token is dropped and the stream resumes from "now" — writes during that specific gap are only caught by TTL expiry, not by the watcher. This is a deliberate trade-off (an unbounded wait for an impossible-to-replay resume token would be worse), not an oversight, but it's real.
- **Per-collection change streams don't scale past some N.** Each watched collection opens its own change-stream cursor and its own polling loop. Past some collection count, a database-level `db.watch()` with an `ns.coll` filter, demultiplexed in-process, would be the next step rather than one cursor per collection.
- **Local-tier memory cost grows with instance-count × hot-key-count.** Each app instance holds its own bounded LRU; that's the whole point (it's what makes a hit not a network round trip), but it means the aggregate memory cost of the hot working set scales with fleet size, not just working-set size. Worth knowing before sizing `localCapacity` on a large fleet.

## Packages

| Package | What it is |
|---|---|
| [`cache-coherence`](packages/core) | The Mongoose plugin, `TwoTierCache`, Redis backends, Prometheus metrics. |
| [`cache-coherence-watcher`](packages/watcher) | The standalone change-stream service — embeddable (`startWatcher()`) or a CLI (`cache-coherence-watcher config.json`). |

## Development

```bash
npm ci
npm run build
npm run lint
npm run test:unit          # no external services required
npm run test:integration   # spins its own ephemeral Mongo replica set + Redis
```

MIT licensed — see [`LICENSE`](LICENSE).
