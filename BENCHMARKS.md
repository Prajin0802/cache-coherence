# Benchmarks

Generated 2026-08-02T07:16:25.001Z by `npm run bench` in `benchmarks/`. Regenerate with the same command - these numbers are not hand-edited.

All benchmarks run against a real ephemeral single-node MongoDB replica set and a real Redis instance, not mocks.

## Cache hit rate

Zipfian workload (theta=0.99) over a 10000-key keyspace, 1000-entry local tier, 100000 measured requests after a 20000-request warmup.

| Outcome | Count | Share |
|---|---|---|
| local hit | 67122 | 67.1% |
| remote hit | 28258 | 28.3% |
| local miss (uncounted, falls through) | 32878 | 32.9% |
| remote miss (full miss) | 4620 | 4.6% |

**Overall hit rate: 71.8%** at 19182 req/s.

## Read latency, cached vs. uncached

![p50 latency comparison](benchmarks/results/latency-chart.svg)

Real MongoDB origin (ephemeral replica set) vs. a Redis-backed TwoTierCache, 5000 measured reads over a 2000-key keyspace.

| Path | Mean | p50 | p95 | p99 | Max |
|---|---|---|---|---|---|
| Uncached (origin) | 0.085ms | 0.072ms | 0.138ms | 0.257ms | 10.138ms |
| Cached, local-tier hit | 0.040ms | 0.001ms | 0.356ms | 0.383ms | 0.726ms |
| Cached, remote-tier hit | 0.142ms | 0.139ms | 0.162ms | 0.193ms | 0.452ms |

**Local-tier hit is 82.4x faster than the origin at p50.**

## Cross-instance staleness (broadcast on vs. off)

How long a second cache instance keeps serving a stale local-tier copy after the first instance evicts, broadcast on vs. off.

| Scenario | Mean | p50 | p95 | p99 | Max | Converged |
|---|---|---|---|---|---|---|
| Broadcast on | 2.565ms | 2.826ms | 3.107ms | 3.335ms | 3.335ms | 50/50 |
| Broadcast off | - | - | - | - | - | 0/10 within 300ms |

Without broadcast, a stale local-tier copy is only ever cleared by TTL expiry - never within this benchmark's poll window.

## Time to consistency (watcher on vs. off)

Time from an out-of-band raw MongoDB write (never touching the app's own model) until the cache stops serving the stale value, watcher on vs. off.

| Scenario | Mean | p50 | p95 | p99 | Max | Converged |
|---|---|---|---|---|---|---|
| Watcher on | 6.449ms | 6.283ms | 7.816ms | 11.650ms | 11.650ms | 30/30 |
| Watcher off | - | - | - | - | - | 0/10 within 500ms |

Without the watcher, a write that bypasses the app's own model is never caught - the cache only self-corrects on TTL expiry.

