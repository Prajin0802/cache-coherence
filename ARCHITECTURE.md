# Architecture

This is a from-scratch, generalized reimplementation of a pattern proven in production: structural cache invalidation for MongoDB/Mongoose, backed by two independent, redundant layers — an ORM write hook and a standalone change-stream watcher — rather than a single point of failure.

## Repo shape

```
packages/
  core/      # published as "cache-coherence" — the Mongoose plugin + TwoTierCache
  watcher/   # published as "cache-coherence-watcher" — standalone change-stream service
examples/
  demo-app/  # Product Inventory API, the before/after demo (see README)
benchmarks/  # hit rate, latency, broadcast, and time-to-consistency measurements
```

`packages/*` are the two publishable units. `examples/` and `benchmarks/` depend on them like any consumer would, via npm workspaces during development.

## Why two independent layers

A cache wrapper that requires `cache.invalidate(key)` at every write call site is a discipline problem: miss one — a bulk script, a different service writing to the same database, a raw driver call — and reads go silently stale forever. This library treats invalidation as structural instead, with two mechanisms that fail differently:

1. **In-process Mongoose hook** (`attachCacheCoherence`) — fires synchronously as part of the write, zero added latency to see the eviction, but only sees writes that go through the wrapped Mongoose model in *this* process, and can't resolve a document id for a pure filter-based `updateMany`/`deleteMany`.
2. **Standalone change-stream watcher** — reads MongoDB's oplog via a change stream, so it catches writes from any source: another service, a raw driver script, a `mongosh` session, or exactly the filter-based bulk writes the hook can't resolve (a change-stream event fires once per *affected document*, with a real `_id`, regardless of how the write was issued).

Either layer alone leaves a gap. Together, the only way a write can go unseen is if the watcher's own process is down *and* the write is filter-based *and* it happens through a raw connection — the "belt and braces" case is deliberately hard to construct.

## `packages/core`

### `TwoTierCache`

A read-through cache: an in-process `lru-cache` tier checked first, a pluggable remote tier (`RemoteStore` interface — `RedisRemoteStore` is the reference implementation, `InMemoryRemoteStore` exists for dependency-free unit tests) checked on local miss.

```ts
interface RemoteStore {
  read(key: string): Promise<string | null>;
  write(key: string, value: string, ttlSeconds: number, onlyIfAbsent: boolean): Promise<boolean>;
  remove(key: string): Promise<void>;
}
```

Key points:

- **Keying**: `keyFor({ scope, id })` → `` `${namespace}/${scope}/${id}` ``. `scope` is normally the collection name; `namespace` isolates one `TwoTierCache`'s keys and broadcast channel from any other sharing the same Redis deployment.
- **`store()`** defaults to `SET ... NX` semantics (`onlyIfAbsent: true`) — a cache fill never clobbers a value another process already wrote. `ttlSeconds <= 0` means "don't cache this value at all," a real opt-out rather than a zero-second TTL race.
- **`evict()`** always clears both tiers synchronously and, only when `{ announce: true }`, publishes the cache key on `` `${namespace}/evictions` `` so other process instances drop their own local copy too.
- **`lookupWithTier()`** reports which tier served a value (`local` | `remote` | `miss`) — this is what the demo app's `X-Cache-Tier` response header is built on, and what benchmarks measure.

### Broadcast (`Broadcaster` / `RedisBroadcaster`)

Redis pub/sub genuinely needs two separate connections — a subscribed connection can't issue ordinary commands — so `RedisBroadcaster` takes a `subscriber` and a `publisher` explicitly:

```ts
interface Broadcaster {
  listen(channel: string, onMessage: (payload: string) => void): Promise<void>;
  announce(channel: string, payload: string): Promise<void>;
}
```

Broadcast is opt-in per `TwoTierCache` (pass a `broadcaster`) and per-eviction (`{ announce: true }`). Without it, cross-instance staleness is bounded only by the local tier's TTL — see [`BENCHMARKS.md`](BENCHMARKS.md) for exactly how long that takes in practice.

### The Mongoose plugin (`attachCacheCoherence`)

```ts
const MUTATING_OPS = [
  "save", "update", "updateOne", "updateMany", "findOneAndUpdate",
  "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete", "findOneAndRemove",
];
```

Registers a `post` hook for every op in that list. Mongoose runs post hooks under two different `this` shapes depending on whether the call was document middleware (`save`) or query middleware (everything else) — `resolveDocId()` (`packages/core/src/resolveDocId.ts`) is a small, pure, framework-free function that reconciles both shapes and is unit-tested in isolation from Mongoose entirely, since it's the single most test-critical piece of the hook.

`updateMany`/`deleteMany` are included in the op list even though a single event carries no usable `_id` — not because the hook can invalidate anything for them, but so `onUnresolvedId` can report the gap accurately instead of the hook having zero visibility into it at all. Closing that specific gap is the watcher's job.

Idempotent registration: a `Symbol.for("cache-coherence/attached")` flag on the schema means calling `attachCacheCoherence` twice on the same schema is a no-op, not a double-hook.

### Metrics

`createPromMetricsRecorder` (in `cache-coherence/metrics`, a separate entry point so importing the library's main module never requires `prom-client` to be installed) wires six counters:

| Metric | Labels |
|---|---|
| `cache_coherence_lookups_total` | `outcome` (local-hit / local-miss / remote-hit / remote-miss), `scope` |
| `cache_coherence_writes_total` | `scope` |
| `cache_coherence_evictions_total` | `scope`, `announced` |
| `cache_coherence_evictions_received_total` | — |
| `cache_coherence_faults_total` | `operation`, `scope` |
| `cache_coherence_unresolved_id_total` | `collection`, `operation` |

`METRIC_NAMES` is exported specifically so a test can assert every metric here is actually exercised at least once — a metrics-contract test, so a dead, never-incremented counter fails CI instead of quietly rotting.

## `packages/watcher`

### Change-stream pipeline

```ts
const WATCH_PIPELINE = [
  { $match: { operationType: { $in: ["update", "replace", "delete"] } } },
  { $project: { operationType: 1, documentKey: 1, ns: 1 } },
];
db.collection(name).watch(pipeline, {
  readPreference: "primary",
  maxAwaitTimeMS: 500,
  resumeAfter: <persisted token>, // or startAtOperationTime on a fresh stream
});
```

On every change event, `changeStreamConsumer.ts` evicts `{ scope: collectionName, id: String(documentKey._id) }` — the same key a same-namespace `TwoTierCache` would compute for that document — with `announce` following the watcher's `broadcast` config (default `true`; unlike the in-process hook, the watcher has no argument for defaulting broadcast off, since its entire reason to exist is reaching state the in-process hook cannot).

### Resume tokens

`MongoResumeTokenStore` persists the stream's resume token to a small collection (`__cache_coherence_resume_tokens__`) so a restarted watcher resumes from where it left off instead of from "now." Saves are throttled (every 25 events or 2 seconds, whichever comes first) so the token store doesn't become a write bottleneck — a crash can still lose a small, bounded window of already-processed-but-unpersisted progress, with cache TTL as the backstop.

Because change events are handled off the stream's `"change"` listener (which can't be `async`), handling is fire-and-forget from the stream's point of view. `startChangeStreamConsumer`'s `close()` tracks every in-flight handler and drains them (`Promise.allSettled`) before returning — without this, a handler's resume-token write can still be mid-flight when the caller closes the shared `MongoClient`, turning an ordinary graceful shutdown into an unhandled `MongoClientClosedError` rejection. (This is exactly the kind of async-lifecycle bug that's invisible until you run a real shutdown under a real client — see the git history for how it was found.)

On `ChangeStreamHistoryLost` (the oplog rolled past a resume token — `isNonResumableError()`), the token is dropped and the stream restarts from "now": a bounded staleness window, not an unbounded one, with TTL as the ultimate backstop. Every other stream error retries with exponential backoff and full jitter (`computeBackoffDelayMs`: `min(capMs, baseMs * 2^attempt) * random()`), so a fleet of watcher instances recovering from a shared outage doesn't retry in lockstep.

### Discovery

Two mechanisms, config wins if present:

1. **Explicit `collections` config** — deterministic, what the demo app and every current test use.
2. **Self-describing Mongo registry** (`__cache_coherence_registry__`) — `discovery.ts` polls this collection (default every 30s) when `collections` is omitted, resolving `{ name: doc._id, namespace: doc.namespace }` for each entry.

**Known gap**: mechanism 2's read side is implemented and tested, but nothing on the `packages/core` side currently *writes* to that collection — `registerCollection()` in `registry.ts` is a same-process, in-memory `Map`, not a Mongo upsert, despite what its own doc comment implies. Auto-discovery only works today if something else populates the registry collection; every real usage (demo app, tests) uses explicit config. Wiring the plugin side up is the natural next step, tracked in [Known Limitations](README.md#known-limitations-and-what-id-do-differently-at-larger-scale).

### HTTP surface

`/health` → `{ status: "ok" | "degraded", streamsOpen: <count> }`, live on every request, not a startup snapshot. `/metrics` → the watcher's own Prometheus registry (the six core metrics plus `cache_coherence_watcher_resume_token_invalid_total`).

## Data flow, end to end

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

The in-process hooks (solid arrows from the Mongoose models) only ever see writes through their own model. The watcher (bottom) sees every write to the collection, via the oplog, regardless of source — that's what closes the gap the dotted "raw write" arrow represents.

## Known, permanent limitations

Documented candidly rather than left implicit — see [README § Known Limitations](README.md#known-limitations-and-what-id-do-differently-at-larger-scale) for the full list and reasoning. The short version: custom (non-default) cache keys aren't watcher-covered, a long watcher outage past the oplog window means a bounded-but-nonzero missed window, per-collection change streams don't scale past some N, and the Mongo-registry auto-discovery path is read-only-implemented (see above).
