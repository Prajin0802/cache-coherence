import { describe, expect, it, vi } from "vitest";
import { resolveCollections, startDiscoveryPolling, type RegistryCollectionLike } from "../../src/discovery.js";
import type { WatcherConfig } from "../../src/types.js";

function baseConfig(overrides: Partial<WatcherConfig> = {}): WatcherConfig {
  return { mongoUri: "mongodb://localhost/test", redisUrl: "redis://localhost", defaultNamespace: "demo", ...overrides };
}

function fakeRegistry(docs: Array<{ _id: string; namespace: string }>): RegistryCollectionLike {
  return {
    find() {
      return { toArray: async () => docs };
    },
  };
}

describe("resolveCollections", () => {
  it("returns the explicit config list unchanged when collections is set — config wins", async () => {
    const config = baseConfig({ collections: [{ name: "products" }, { name: "orders", namespace: "orders-ns" }] });
    const registry = fakeRegistry([{ _id: "should-not-be-used", namespace: "x" }]);

    const result = await resolveCollections(config, registry);

    expect(result).toEqual([{ name: "products" }, { name: "orders", namespace: "orders-ns" }]);
  });

  it("falls back to the Mongo registry collection when collections is omitted", async () => {
    const config = baseConfig();
    const registry = fakeRegistry([
      { _id: "products", namespace: "demo" },
      { _id: "orders", namespace: "orders-ns" },
    ]);

    const result = await resolveCollections(config, registry);

    expect(result).toEqual([
      { name: "products", namespace: "demo" },
      { name: "orders", namespace: "orders-ns" },
    ]);
  });

  it("falls back to the registry when collections is an empty array too", async () => {
    const config = baseConfig({ collections: [] });
    const registry = fakeRegistry([{ _id: "products", namespace: "demo" }]);

    const result = await resolveCollections(config, registry);

    expect(result).toEqual([{ name: "products", namespace: "demo" }]);
  });
});

describe("startDiscoveryPolling", () => {
  it("with an explicit collections list, calls onUpdate once and never schedules a poll", () => {
    const config = baseConfig({ collections: [{ name: "products" }] });
    const registry = fakeRegistry([]);
    const onUpdate = vi.fn();
    const setIntervalFn = vi.fn();
    const clearIntervalFn = vi.fn();

    const handle = startDiscoveryPolling({ config, registry, onUpdate, setIntervalFn, clearIntervalFn });

    expect(onUpdate).toHaveBeenCalledWith([{ name: "products" }]);
    expect(setIntervalFn).not.toHaveBeenCalled();
    handle.stop();
    expect(clearIntervalFn).not.toHaveBeenCalled();
  });

  it("with registry discovery, polls on the configured interval and stops cleanly", () => {
    const config = baseConfig({ discoveryPollIntervalMs: 5000 });
    const registry = fakeRegistry([{ _id: "products", namespace: "demo" }]);
    const onUpdate = vi.fn();
    const fakeTimer = { id: "timer-1" };
    const setIntervalFn = vi.fn().mockReturnValue(fakeTimer);
    const clearIntervalFn = vi.fn();

    const handle = startDiscoveryPolling({ config, registry, onUpdate, setIntervalFn, clearIntervalFn });

    expect(setIntervalFn).toHaveBeenCalledWith(expect.any(Function), 5000);
    handle.stop();
    expect(clearIntervalFn).toHaveBeenCalledWith(fakeTimer);
  });
});
