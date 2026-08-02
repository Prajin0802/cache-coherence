// Reads every results/*.json the bench scripts produced and renders them
// into one BENCHMARKS.md at the repo root - meant to be read standalone,
// nobody should have to re-run anything just to see the numbers.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LatencyStats } from "./stats.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.join(here, "..", "results");
const repoRoot = path.join(here, "..", "..");
const outputPath = path.join(repoRoot, "BENCHMARKS.md");
const chartPath = path.join(resultsDir, "latency-chart.svg");

interface HitRateResult {
  keyspace: number;
  theta: number;
  localCapacity: number;
  warmupRequests: number;
  measuredRequests: number;
  counts: { "local-hit": number; "local-miss": number; "remote-hit": number; "remote-miss": number };
  hitRate: number;
  requestsPerSecond: number;
}

interface LatencyResult {
  keyspace: number;
  warmupRequests: number;
  measuredRequests: number;
  results: { uncachedOrigin: LatencyStats; cachedLocalHit: LatencyStats; cachedRemoteHit: LatencyStats };
  localHitSpeedupP50: number;
}

interface BroadcastLatencyResult {
  broadcastRuns: number;
  noBroadcastRuns: number;
  noBroadcastTimeoutMs: number;
  broadcastOn: { stats: LatencyStats | null; timeouts: number };
  broadcastOff: { convergedWithinTimeout: number; totalRuns: number };
}

interface TimeToConsistencyResult {
  withWatcherRuns: number;
  withoutWatcherRuns: number;
  noWatcherTimeoutMs: number;
  watcherOff: { convergedWithinTimeout: number; totalRuns: number };
  watcherOn: { stats: LatencyStats | null; timeouts: number };
}

async function loadResult<T>(name: string): Promise<T | undefined> {
  try {
    const raw = await readFile(path.join(resultsDir, `${name}.json`), "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

const ms = (n: number) => `${n.toFixed(3)}ms`;
const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

function statsRow(label: string, stats: LatencyStats): string {
  return `| ${label} | ${ms(stats.meanMs)} | ${ms(stats.p50Ms)} | ${ms(stats.p95Ms)} | ${ms(stats.p99Ms)} | ${ms(stats.maxMs)} |`;
}

function renderHitRate(result: HitRateResult | undefined): string {
  if (!result) return "_hitRate.bench.ts has not been run yet - run `npm run bench:hitrate`._\n";
  const { counts } = result;
  return [
    `Zipfian workload (theta=${result.theta}) over a ${result.keyspace}-key keyspace, ${result.localCapacity}-entry local tier, ${result.measuredRequests} measured requests after a ${result.warmupRequests}-request warmup.`,
    "",
    "| Outcome | Count | Share |",
    "|---|---|---|",
    `| local hit | ${counts["local-hit"]} | ${pct(counts["local-hit"] / result.measuredRequests)} |`,
    `| remote hit | ${counts["remote-hit"]} | ${pct(counts["remote-hit"] / result.measuredRequests)} |`,
    `| local miss (uncounted, falls through) | ${counts["local-miss"]} | ${pct(counts["local-miss"] / result.measuredRequests)} |`,
    `| remote miss (full miss) | ${counts["remote-miss"]} | ${pct(counts["remote-miss"] / result.measuredRequests)} |`,
    "",
    `**Overall hit rate: ${pct(result.hitRate)}** at ${result.requestsPerSecond.toFixed(0)} req/s.`,
    "",
  ].join("\n");
}

function renderLatency(result: LatencyResult | undefined): string {
  if (!result) return "_latency.bench.ts has not been run yet - run `npm run bench:latency`._\n";
  const { results } = result;
  return [
    `Real MongoDB origin (ephemeral replica set) vs. a Redis-backed TwoTierCache, ${result.measuredRequests} measured reads over a ${result.keyspace}-key keyspace.`,
    "",
    "| Path | Mean | p50 | p95 | p99 | Max |",
    "|---|---|---|---|---|---|",
    statsRow("Uncached (origin)", results.uncachedOrigin),
    statsRow("Cached, local-tier hit", results.cachedLocalHit),
    statsRow("Cached, remote-tier hit", results.cachedRemoteHit),
    "",
    `**Local-tier hit is ${result.localHitSpeedupP50.toFixed(1)}x faster than the origin at p50.**`,
    "",
  ].join("\n");
}

function renderBroadcastLatency(result: BroadcastLatencyResult | undefined): string {
  if (!result) return "_broadcastLatency.bench.ts has not been run yet - run `npm run bench:broadcast`._\n";
  const lines = [
    "How long a second cache instance keeps serving a stale local-tier copy after the first instance evicts, broadcast on vs. off.",
    "",
    "| Scenario | Mean | p50 | p95 | p99 | Max | Converged |",
    "|---|---|---|---|---|---|---|",
  ];
  if (result.broadcastOn.stats) {
    lines.push(
      statsRow("Broadcast on", result.broadcastOn.stats).replace(
        / \|$/,
        ` | ${result.broadcastRuns - result.broadcastOn.timeouts}/${result.broadcastRuns} |`,
      ),
    );
  } else {
    lines.push(`| Broadcast on | - | - | - | - | - | 0/${result.broadcastRuns} |`);
  }
  lines.push(
    `| Broadcast off | - | - | - | - | - | ${result.broadcastOff.convergedWithinTimeout}/${result.broadcastOff.totalRuns} within ${result.noBroadcastTimeoutMs}ms |`,
  );
  lines.push(
    "",
    "Without broadcast, a stale local-tier copy is only ever cleared by TTL expiry - never within this benchmark's poll window.",
    "",
  );
  return lines.join("\n");
}

function renderTimeToConsistency(result: TimeToConsistencyResult | undefined): string {
  if (!result) return "_timeToConsistency.bench.ts has not been run yet - run `npm run bench:ttc`._\n";
  const lines = [
    "Time from an out-of-band raw MongoDB write (never touching the app's own model) until the cache stops serving the stale value, watcher on vs. off.",
    "",
    "| Scenario | Mean | p50 | p95 | p99 | Max | Converged |",
    "|---|---|---|---|---|---|---|",
  ];
  if (result.watcherOn.stats) {
    lines.push(
      statsRow("Watcher on", result.watcherOn.stats).replace(
        / \|$/,
        ` | ${result.withWatcherRuns - result.watcherOn.timeouts}/${result.withWatcherRuns} |`,
      ),
    );
  } else {
    lines.push(`| Watcher on | - | - | - | - | - | 0/${result.withWatcherRuns} |`);
  }
  lines.push(
    `| Watcher off | - | - | - | - | - | ${result.watcherOff.convergedWithinTimeout}/${result.watcherOff.totalRuns} within ${result.noWatcherTimeoutMs}ms |`,
  );
  lines.push(
    "",
    "Without the watcher, a write that bypasses the app's own model is never caught - the cache only self-corrects on TTL expiry.",
    "",
  );
  return lines.join("\n");
}

/** Hand-rolled SVG bar chart - skips pulling in a chart library or a native canvas dependency for one image. */
function renderLatencyChartSvg(result: LatencyResult | undefined): string | undefined {
  if (!result) return undefined;
  const bars: Array<{ label: string; valueMs: number; color: string }> = [
    { label: "Uncached (origin)", valueMs: result.results.uncachedOrigin.p50Ms, color: "#c0392b" },
    { label: "Cached, remote hit", valueMs: result.results.cachedRemoteHit.p50Ms, color: "#e67e22" },
    { label: "Cached, local hit", valueMs: result.results.cachedLocalHit.p50Ms, color: "#27ae60" },
  ];
  const max = Math.max(...bars.map((b) => b.valueMs), 0.001);
  const width = 640;
  const barHeight = 40;
  const gap = 20;
  const labelWidth = 180;
  const chartWidth = width - labelWidth - 80;
  const height = bars.length * (barHeight + gap) + gap;

  const rows = bars
    .map((bar, i) => {
      const y = gap + i * (barHeight + gap);
      const barWidth = Math.max(2, (bar.valueMs / max) * chartWidth);
      return `
    <text x="${labelWidth - 10}" y="${y + barHeight / 2 + 5}" text-anchor="end" font-size="14" font-family="sans-serif" fill="#333">${bar.label}</text>
    <rect x="${labelWidth}" y="${y}" width="${barWidth}" height="${barHeight}" fill="${bar.color}" rx="4" />
    <text x="${labelWidth + barWidth + 8}" y="${y + barHeight / 2 + 5}" font-size="14" font-family="sans-serif" fill="#333">${bar.valueMs.toFixed(3)}ms</text>`;
    })
    .join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="white" />
  <text x="${width / 2}" y="16" text-anchor="middle" font-size="14" font-family="sans-serif" fill="#333" font-weight="bold">p50 read latency (lower is better)</text>
  ${rows}
</svg>
`;
}

async function main(): Promise<void> {
  const [hitRate, latency, broadcastLatency, timeToConsistency] = await Promise.all([
    loadResult<HitRateResult>("hitRate"),
    loadResult<LatencyResult>("latency"),
    loadResult<BroadcastLatencyResult>("broadcastLatency"),
    loadResult<TimeToConsistencyResult>("timeToConsistency"),
  ]);

  await mkdir(resultsDir, { recursive: true });
  const svg = renderLatencyChartSvg(latency);
  if (svg) {
    await writeFile(chartPath, svg, "utf8");
  }

  const chartSection = svg
    ? `![p50 latency comparison](benchmarks/results/latency-chart.svg)\n\n`
    : "";

  const md = `# Benchmarks

Generated ${new Date().toISOString()} by \`npm run bench\` in \`benchmarks/\`. Regenerate with the same command - these numbers are not hand-edited.

All benchmarks run against a real ephemeral single-node MongoDB replica set and a real Redis instance, not mocks.

## Cache hit rate

${renderHitRate(hitRate)}
## Read latency, cached vs. uncached

${chartSection}${renderLatency(latency)}
## Cross-instance staleness (broadcast on vs. off)

${renderBroadcastLatency(broadcastLatency)}
## Time to consistency (watcher on vs. off)

${renderTimeToConsistency(timeToConsistency)}
`;

  await writeFile(outputPath, md, "utf8");
  console.log(`wrote ${path.relative(process.cwd(), outputPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
