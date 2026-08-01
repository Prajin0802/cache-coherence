import { Counter, type Registry } from "prom-client";
import type { MetricsRecorder } from "./types.js";

/**
 * Every metric name this recorder registers. Exported so a test can assert
 * the set actually incremented is exactly this set — no metric defined here
 * ever ships un-exercised by a test (a dead counter, like the reference
 * implementation's, fails CI instead of quietly rotting).
 */
export const METRIC_NAMES = [
  "cache_coherence_lookups_total",
  "cache_coherence_writes_total",
  "cache_coherence_evictions_total",
  "cache_coherence_evictions_received_total",
  "cache_coherence_faults_total",
  "cache_coherence_unresolved_id_total",
] as const;

/**
 * The default MetricsRecorder, backed by prom-client. Lives in its own
 * module (not re-exported from index.ts) so importing the library's main
 * entry point never requires prom-client to be installed — only consumers
 * who explicitly pull in "cache-coherence/metrics" pay for it.
 */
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
