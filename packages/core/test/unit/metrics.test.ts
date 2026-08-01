import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { createPromMetricsRecorder, METRIC_NAMES } from "../../src/metrics.js";

describe("createPromMetricsRecorder", () => {
  it("every declared metric increments when its recorder method is called", async () => {
    const registry = new Registry();
    const metrics = createPromMetricsRecorder(registry);

    metrics.recordLookup("local-hit", "widgets");
    metrics.recordLookup("local-miss", "widgets");
    metrics.recordLookup("remote-hit", "widgets");
    metrics.recordLookup("remote-miss", "widgets");
    metrics.recordWrite("widgets");
    metrics.recordEviction("widgets", true);
    metrics.recordEvictionReceived();
    metrics.recordFault("read", "widgets");
    metrics.recordUnresolvedId("widgets", "updateMany");

    const exercisedNames = new Set<string>();
    for (const metric of await registry.getMetricsAsJSON()) {
      const total = metric.values.reduce((sum, v) => sum + v.value, 0);
      if (total > 0) exercisedNames.add(metric.name);
    }

    for (const name of METRIC_NAMES) {
      expect(exercisedNames, `metric "${name}" was registered but never incremented`).toContain(name);
    }
  });

  it("registers exactly the metrics declared in METRIC_NAMES — no dead metrics, none missing", async () => {
    const registry = new Registry();
    createPromMetricsRecorder(registry);

    const registeredNames = (await registry.getMetricsAsJSON()).map((m) => m.name).sort();
    expect(registeredNames).toEqual([...METRIC_NAMES].sort());
  });
});
