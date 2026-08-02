# cache-coherence-watcher

Standalone MongoDB change-stream watcher for [`cache-coherence`](https://www.npmjs.com/package/cache-coherence): catches cache-invalidating writes from any source, including ones that never touch your app's own Mongoose model.

[![npm](https://img.shields.io/npm/v/cache-coherence-watcher.svg)](https://www.npmjs.com/package/cache-coherence-watcher)
[![CI](https://github.com/Prajin0802/cache-coherence/actions/workflows/ci.yml/badge.svg)](https://github.com/Prajin0802/cache-coherence/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/cache-coherence-watcher.svg)](https://github.com/Prajin0802/cache-coherence/blob/main/LICENSE)

## Why this exists

`cache-coherence`'s Mongoose hook auto-invalidates on every write through your app's own model — but it structurally cannot see writes from anywhere else: another service touching the same database, a raw driver script, a one-off `mongosh` fix, or a filter-based `updateMany` whose middleware never tells the hook which documents actually changed.

This package is the belt-and-suspenders layer: a separate process that reads MongoDB's change stream directly — the database's own internal write log — and evicts the corresponding cache entry for every changed document, regardless of what wrote it. A change-stream event carries a real document id per affected document even for bulk writes, closing the exact gap the in-process hook can't.

Requires MongoDB running as a replica set (even a single-node one — change streams need the oplog, which only exists under replication).

## Install

As a standalone CLI:

```bash
npm install -g cache-coherence-watcher
```

Or embedded in your own process:

```bash
npm install cache-coherence-watcher
```

## Run it: CLI

```json
// watcher-config.json
{
  "mongoUri": "mongodb://localhost:27017/my-app?replicaSet=rs0",
  "dbName": "my-app",
  "redisUrl": "redis://localhost:6379",
  "defaultNamespace": "my-app",
  "collections": [{ "name": "products" }],
  "broadcast": true,
  "httpPort": 3100
}
```

```bash
cache-coherence-watcher ./watcher-config.json
```

`defaultNamespace` must match the `namespace` your app's own `TwoTierCache` uses — that's what makes the key this watcher computes for a document line up with the key your app already cached it under.

## Run it: embedded

```ts
import { startWatcher } from "cache-coherence-watcher";

const handle = await startWatcher({
  mongoUri: process.env.MONGO_URI!,
  dbName: "my-app",
  redisUrl: process.env.REDIS_URL!,
  defaultNamespace: "my-app",
  collections: [{ name: "products" }],
});

// later, on shutdown:
await handle.close();
```

## What you get

- **Resume-token persistence** — a restarted watcher resumes from where it left off (a small Mongo collection tracks its position in the change stream), not from "now." If the oplog has rolled past a saved token by the time it reconnects, the token is dropped and the stream resumes from "now" instead — a bounded staleness window rather than hanging forever.
- **Exponential backoff with full jitter** on stream errors, so a fleet of watcher instances recovering from a shared outage doesn't retry in lockstep.
- **`/health`** (`{ status, streamsOpen }`, live per-request) and **`/metrics`** (Prometheus, via `httpPort`) for orchestrator probes and scraping.
- **Broadcast by default** (`broadcast: true`) — evictions are published so app instances' local cache tiers drop the stale copy too, not just the shared Redis tier.

## Discovery: explicit config vs. auto-discovery

Two ways to tell the watcher which collections to watch, config wins if present:

1. **Explicit `collections` list** (shown above) — deterministic, what every current example and test uses.
2. **Self-describing Mongo registry** — omit `collections` and the watcher polls a `__cache_coherence_registry__` collection instead. **Currently only the read side of this is implemented** — nothing in `cache-coherence` yet writes to that collection automatically, so use explicit config until that's wired up. See the main repo's Known Limitations for the full, honest list.

## Full docs

Architecture, the change-stream pipeline, resume-token/backoff details, and real benchmark numbers (time-to-consistency with the watcher on vs. off): [github.com/Prajin0802/cache-coherence](https://github.com/Prajin0802/cache-coherence).

MIT licensed.
