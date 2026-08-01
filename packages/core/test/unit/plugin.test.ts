import { describe, expect, it, vi } from "vitest";
import type { Schema } from "mongoose";
import { attachCacheCoherence } from "../../src/plugin.js";
import { TwoTierCache } from "../../src/TwoTierCache.js";
import { InMemoryRemoteStore } from "../../src/backends/InMemoryRemoteStore.js";
import { _resetRegistryForTests, registeredCollections } from "../../src/registry.js";

/**
 * attachCacheCoherence only ever calls schema.post(op, handler) — it never
 * touches anything else on the Schema object — so a fake with just that one
 * method is enough to unit test the wiring without booting real Mongoose.
 */
function fakeSchema() {
  const handlers = new Map<string, (this: unknown, result: unknown) => Promise<void>>();
  return {
    handlers,
    post(op: string, handler: (this: unknown, result: unknown) => Promise<void>) {
      handlers.set(op, handler);
    },
  } as unknown as Schema & { handlers: Map<string, (this: unknown, result: unknown) => Promise<void>> };
}

function makeCache() {
  return new TwoTierCache({ namespace: "test-ns", remote: new InMemoryRemoteStore() });
}

describe("attachCacheCoherence", () => {
  it("registers a post hook for every mutating op exactly once", () => {
    const schema = fakeSchema();
    attachCacheCoherence(schema, { cache: makeCache() });
    expect(schema.handlers.size).toBe(10);
  });

  it("is idempotent when applied twice to the same schema", () => {
    const schema = fakeSchema();
    const postSpy = vi.spyOn(schema, "post");
    attachCacheCoherence(schema, { cache: makeCache() });
    attachCacheCoherence(schema, { cache: makeCache() });
    expect(postSpy).toHaveBeenCalledTimes(10);
  });

  it("does nothing when autoInvalidate is false", () => {
    const schema = fakeSchema();
    attachCacheCoherence(schema, { cache: makeCache(), autoInvalidate: false });
    expect(schema.handlers.size).toBe(0);
  });

  it("evicts the correct locator when a save hook fires with a resolvable id", async () => {
    _resetRegistryForTests();
    const schema = fakeSchema();
    const cache = makeCache();
    const evictSpy = vi.spyOn(cache, "evict");
    attachCacheCoherence(schema, { cache });

    const doc = { _id: "abc123", collection: { name: "widgets" } };
    await schema.handlers.get("save")!.call(doc, doc);

    expect(evictSpy).toHaveBeenCalledWith({ scope: "widgets", id: "abc123" }, { announce: false });
  });

  it("registers the collection for later watcher discovery once a hook fires", async () => {
    _resetRegistryForTests();
    const schema = fakeSchema();
    const cache = makeCache();
    attachCacheCoherence(schema, { cache });

    const doc = { _id: "abc123", collection: { name: "widgets" } };
    await schema.handlers.get("save")!.call(doc, doc);

    const registered = registeredCollections().find((c) => c.collectionName === "widgets");
    expect(registered).toBeDefined();
    expect(registered?.namespace).toBe("test-ns");
  });

  it("reports (but does not throw on) an unresolvable id for a filter-based bulk update", async () => {
    _resetRegistryForTests();
    const schema = fakeSchema();
    const cache = makeCache();
    const evictSpy = vi.spyOn(cache, "evict");
    const onUnresolvedId = vi.fn();
    attachCacheCoherence(schema, { cache, onUnresolvedId });

    const ctx = {
      model: { collection: { name: "widgets" } },
      getFilter: () => ({ category: "seasonal" }),
    };
    const writeResult = { acknowledged: true, modifiedCount: 12 };
    await schema.handlers.get("updateMany")!.call(ctx, writeResult);

    expect(evictSpy).not.toHaveBeenCalled();
    expect(onUnresolvedId).toHaveBeenCalledWith({
      operation: "updateMany",
      collectionName: "widgets",
      filter: { category: "seasonal" },
    });
  });

  it("passes announce through to evict() when announceOnInvalidate is set", async () => {
    _resetRegistryForTests();
    const schema = fakeSchema();
    const cache = makeCache();
    const evictSpy = vi.spyOn(cache, "evict");
    attachCacheCoherence(schema, { cache, announceOnInvalidate: true });

    const doc = { _id: "xyz", collection: { name: "widgets" } };
    await schema.handlers.get("deleteOne")!.call(doc, doc);

    expect(evictSpy).toHaveBeenCalledWith({ scope: "widgets", id: "xyz" }, { announce: true });
  });

  it("supports a custom buildLocator for derived cache keys", async () => {
    _resetRegistryForTests();
    const schema = fakeSchema();
    const cache = makeCache();
    const evictSpy = vi.spyOn(cache, "evict");
    attachCacheCoherence(schema, {
      cache,
      buildLocator: (doc) => ({ scope: "byTeam", id: String((doc as { teamId?: string }).teamId) }),
    });

    const doc = { _id: "p1", teamId: "team-9", collection: { name: "widgets" } };
    await schema.handlers.get("save")!.call(doc, doc);

    expect(evictSpy).toHaveBeenCalledWith({ scope: "byTeam", id: "team-9" }, { announce: false });
  });
});
