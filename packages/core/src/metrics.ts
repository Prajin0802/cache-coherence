import { Counter, type Registry } from "prom-client";
import type { MetricsRecorder } from "./types.js";

// Every metric name below, exported so a test can assert each one actually
// gets incremented somewhere. Point of this: a dead, never-fired counter
// fails CI instead of just sitting there looking useful.
export const METRIC_NAMES = [
  "cache_coherence_lookups_total",
  "cache_coherence_writes_total",
  "cache_coherence_evictions_total",
  "cache_coherence_evictions_received_total",
  "cache_coherence_faults_total",
  "cache_coherence_unresolved_id_total",
] as const;

// The default MetricsRecorder, prom-client-backed. Kept out of index.ts on
// purpose - importing the main entry point shouldn't require prom-client
// to even be installed. Only pulling in "cache-coherence/metrics" costs you.
export function createPromMetricsRecorder(registry: Registry): MetricsRecorder {
  const lookups = new Counter({
    name: "cache_coherence_lookups_total",
    help: "Cache lookups by outcome and scope.",
    labelNames: ["outcome", "scope"],
    registers: [registry],
  });
  const writes = new Counter({
    name: "cache_coherence_writes_total",
    help: "Successful remote-tier writes by scope.",
    labelNames: ["scope"],
    registers: [registry],
  });
  const evictions = new Counter({
    name: "cache_coherence_evictions_total",
    help: "Cache evictions by scope, labeled by whether they were broadcast.",
    labelNames: ["scope", "announced"],
    registers: [registry],
  });
  const evictionsReceived = new Counter({
    name: "cache_coherence_evictions_received_total",
    help: "Evictions applied to the local tier because another process announced them.",
    registers: [registry],
  });
  const faults = new Counter({
    name: "cache_coherence_faults_total",
    help: "Remote-store operations that threw, by operation and scope.",
    labelNames: ["operation", "scope"],
    registers: [registry],
  });
  const unresolvedId = new Counter({
    name: "cache_coherence_unresolved_id_total",
    help: "Mutating ops the in-process hook could not resolve to a document id — the bulk-update coverage gap the watcher closes.",
    labelNames: ["collection", "operation"],
    registers: [registry],
  });

  return {
    recordLookup(outcome, scope) {
      lookups.inc({ outcome, scope });
    },
    recordWrite(scope) {
      writes.inc({ scope });
    },
    recordEviction(scope, announced) {
      evictions.inc({ scope, announced: String(announced) });
    },
    recordEvictionReceived() {
      evictionsReceived.inc();
    },
    recordFault(operation, scope) {
      faults.inc({ operation, scope });
    },
    recordUnresolvedId(collection, operation) {
      unresolvedId.inc({ collection, operation });
    },
  };
}
