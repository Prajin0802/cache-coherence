import { describe, expect, it } from "vitest";
import { MongoResumeTokenStore, type ResumeTokenCollectionLike } from "../../src/resumeTokenStore.js";

function fakeCollection(): ResumeTokenCollectionLike & { docs: Map<string, { _id: string; token: unknown }> } {
  const docs = new Map<string, { _id: string; token: unknown }>();
  return {
    docs,
    async findOne(filter) {
      return docs.get(filter._id) ?? null;
    },
    async updateOne(filter, update) {
      docs.set(filter._id, { _id: filter._id, token: update.$set.token });
    },
    async deleteOne(filter) {
      docs.delete(filter._id);
    },
  };
}

describe("MongoResumeTokenStore", () => {
  it("load() returns undefined when nothing has been saved for a collection", async () => {
    const store = new MongoResumeTokenStore(fakeCollection());
    expect(await store.load("products")).toBeUndefined();
  });

  it("the first save() for a collection persists immediately", async () => {
    const collection = fakeCollection();
    const store = new MongoResumeTokenStore(collection);

    await store.save("products", { _data: "token-1" });

    expect(collection.docs.get("products")?.token).toEqual({ _data: "token-1" });
    expect(await store.load("products")).toEqual({ _data: "token-1" });
  });

  it("throttles subsequent saves: fewer than the event threshold and under the time threshold stay pending, not yet persisted", async () => {
    const collection = fakeCollection();
    let now = 0;
    const store = new MongoResumeTokenStore(collection, { eventThreshold: 25, intervalMs: 2000, now: () => now });

    await store.save("products", { _data: "t0" }); // first save always persists
    now += 100;
    await store.save("products", { _data: "t1" }); // 1 event since, 100ms since — under both thresholds

    expect(collection.docs.get("products")?.token).toEqual({ _data: "t0" }); // still the first value on disk
  });

  it("persists once the event threshold is reached", async () => {
    const collection = fakeCollection();
    const now = 0;
    const store = new MongoResumeTokenStore(collection, { eventThreshold: 3, intervalMs: 60000, now: () => now });

    await store.save("products", { _data: "t0" });
    await store.save("products", { _data: "t1" });
    await store.save("products", { _data: "t2" });
    await store.save("products", { _data: "t3" }); // 3rd event since the last persist

    expect(collection.docs.get("products")?.token).toEqual({ _data: "t3" });
  });

  it("persists once the time threshold elapses, regardless of event count", async () => {
    const collection = fakeCollection();
    let now = 0;
    const store = new MongoResumeTokenStore(collection, { eventThreshold: 1000, intervalMs: 2000, now: () => now });

    await store.save("products", { _data: "t0" });
    now += 2500;
    await store.save("products", { _data: "t1" });

    expect(collection.docs.get("products")?.token).toEqual({ _data: "t1" });
  });

  it("flush() persists a pending token even under both thresholds", async () => {
    const collection = fakeCollection();
    let now = 0;
    const store = new MongoResumeTokenStore(collection, { eventThreshold: 25, intervalMs: 2000, now: () => now });

    await store.save("products", { _data: "t0" });
    now += 50;
    await store.save("products", { _data: "t1" });
    expect(collection.docs.get("products")?.token).toEqual({ _data: "t0" }); // not yet persisted

    await store.flush();
    expect(collection.docs.get("products")?.token).toEqual({ _data: "t1" });
  });

  it("clear() removes the stored token and resets in-memory throttle state for that collection", async () => {
    const collection = fakeCollection();
    const store = new MongoResumeTokenStore(collection);

    await store.save("products", { _data: "t0" });
    await store.clear("products");

    expect(await store.load("products")).toBeUndefined();
    expect(collection.docs.has("products")).toBe(false);
  });
});
