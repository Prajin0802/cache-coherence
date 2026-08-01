import { EventEmitter } from "node:events";
import { InMemoryRemoteStore, TwoTierCache } from "cache-coherence";
import { describe, expect, it, vi } from "vitest";
import {
  computeBackoffDelayMs,
  isNonResumableError,
  startChangeStreamConsumer,
  type WatchableCollection,
} from "../../src/changeStreamConsumer.js";
import { MongoResumeTokenStore, type ResumeTokenCollectionLike } from "../../src/resumeTokenStore.js";

describe("computeBackoffDelayMs", () => {
  it("grows exponentially from the base delay, doubling per attempt", () => {
    const full = () => 1; // full jitter: multiplier 1 means "use the full computed delay"
    expect(computeBackoffDelayMs(0, { baseMs: 500, capMs: 30000, randomFn: full })).toBe(500);
    expect(computeBackoffDelayMs(1, { baseMs: 500, capMs: 30000, randomFn: full })).toBe(1000);
    expect(computeBackoffDelayMs(2, { baseMs: 500, capMs: 30000, randomFn: full })).toBe(2000);
  });

  it("caps at capMs regardless of how large the attempt is", () => {
    const full = () => 1;
    expect(computeBackoffDelayMs(20, { baseMs: 500, capMs: 30000, randomFn: full })).toBe(30000);
  });

  it("scales the delay by randomFn()'s output for jitter", () => {
    const half = () => 0.5;
    expect(computeBackoffDelayMs(1, { baseMs: 500, capMs: 30000, randomFn: half })).toBe(500);
  });
});

describe("isNonResumableError", () => {
  it("recognizes ChangeStreamHistoryLost by numeric code", () => {
    expect(isNonResumableError({ code: 286 })).toBe(true);
  });

  it("recognizes ChangeStreamHistoryLost by codeName", () => {
    expect(isNonResumableError({ codeName: "ChangeStreamHistoryLost" })).toBe(true);
  });

  it("recognizes the NonResumableChangeStreamError error label", () => {
    expect(isNonResumableError({ errorLabels: ["NonResumableChangeStreamError"] })).toBe(true);
  });

  it("returns false for an ordinary error", () => {
    expect(isNonResumableError(new Error("network blip"))).toBe(false);
  });
});

function fakeResumeTokenCollection(): ResumeTokenCollectionLike & { docs: Map<string, { _id: string; token: unknown }> } {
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

class FakeChangeStream extends EventEmitter {
  closed = false;
  async close() {
    this.closed = true;
  }
}

function fakeWatchable(streams: FakeChangeStream[]): WatchableCollection & { calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  let i = 0;
  return {
    calls,
    async watch(pipeline, options) {
      calls.push(options);
      return streams[i++] ?? new FakeChangeStream();
    },
  };
}

describe("startChangeStreamConsumer", () => {
  it("opens the stream with the persisted resume token and the update/replace/delete pipeline", async () => {
    const tokenStore = new MongoResumeTokenStore(fakeResumeTokenCollection());
    await tokenStore.save("products", { _data: "saved-token" });
    const stream = new FakeChangeStream();
    const watchable = fakeWatchable([stream]);
    const cache = new TwoTierCache({ namespace: "demo", remote: new InMemoryRemoteStore() });

    const handle = await startChangeStreamConsumer({ collectionName: "products", watchable, cache, resumeTokenStore: tokenStore });

    expect(watchable.calls[0]?.resumeAfter).toEqual({ _data: "saved-token" });
    await handle.close();
  });

  it("evicts the cache entry for the changed document and persists the new resume token", async () => {
    const tokenStore = new MongoResumeTokenStore(fakeResumeTokenCollection());
    const stream = new FakeChangeStream();
    const watchable = fakeWatchable([stream]);
    const cache = new TwoTierCache({ namespace: "demo", remote: new InMemoryRemoteStore() });
    const locator = { scope: "products", id: "abc123" };
    await cache.store(locator, JSON.stringify({ stock: 5 }), { warmLocalTier: true });

    const handle = await startChangeStreamConsumer({ collectionName: "products", watchable, cache, resumeTokenStore: tokenStore });

    stream.emit("change", { _id: { _data: "token-after-event" }, operationType: "update", documentKey: { _id: "abc123" } });
    await new Promise((resolve) => setImmediate(resolve));

    expect(await cache.lookup(locator)).toBeNull();
    expect(await tokenStore.load("products")).toEqual({ _data: "token-after-event" });
    await handle.close();
  });

  it("on a resumable error, backs off and reopens the stream with the last known resume token", async () => {
    const tokenStore = new MongoResumeTokenStore(fakeResumeTokenCollection());
    const stream1 = new FakeChangeStream();
    const stream2 = new FakeChangeStream();
    const watchable = fakeWatchable([stream1, stream2]);
    const cache = new TwoTierCache({ namespace: "demo", remote: new InMemoryRemoteStore() });
    const setTimeoutFn = vi.fn((cb: () => void) => {
      cb();
      return 0 as unknown;
    });

    const handle = await startChangeStreamConsumer({
      collectionName: "products",
      watchable,
      cache,
      resumeTokenStore: tokenStore,
      setTimeoutFn,
      clearTimeoutFn: vi.fn(),
      randomFn: () => 1,
    });

    stream1.emit("change", { _id: { _data: "tok-1" }, operationType: "update", documentKey: { _id: "x" } });
    await new Promise((resolve) => setImmediate(resolve));

    stream1.emit("error", { message: "connection reset" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(setTimeoutFn).toHaveBeenCalled();
    expect(watchable.calls[1]?.resumeAfter).toEqual({ _data: "tok-1" });
    await handle.close();
  });

  it("on ChangeStreamHistoryLost, clears the resume token and reopens from now (no resumeAfter)", async () => {
    const tokenStore = new MongoResumeTokenStore(fakeResumeTokenCollection());
    await tokenStore.save("products", { _data: "stale-token" });
    const stream1 = new FakeChangeStream();
    const stream2 = new FakeChangeStream();
    const watchable = fakeWatchable([stream1, stream2]);
    const cache = new TwoTierCache({ namespace: "demo", remote: new InMemoryRemoteStore() });
    const setTimeoutFn = vi.fn((cb: () => void) => {
      cb();
      return 0 as unknown;
    });

    const onResumeTokenInvalid = vi.fn();

    const handle = await startChangeStreamConsumer({
      collectionName: "products",
      watchable,
      cache,
      resumeTokenStore: tokenStore,
      setTimeoutFn,
      clearTimeoutFn: vi.fn(),
      onResumeTokenInvalid,
    });

    stream1.emit("error", { code: 286, codeName: "ChangeStreamHistoryLost" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(watchable.calls[1]?.resumeAfter).toBeUndefined();
    expect(await tokenStore.load("products")).toBeUndefined();
    expect(onResumeTokenInvalid).toHaveBeenCalledTimes(1);
    await handle.close();
  });

  it("close() closes the current stream and a reconnect already scheduled before close() is a no-op", async () => {
    const tokenStore = new MongoResumeTokenStore(fakeResumeTokenCollection());
    const stream1 = new FakeChangeStream();
    const watchable = fakeWatchable([stream1]);
    const cache = new TwoTierCache({ namespace: "demo", remote: new InMemoryRemoteStore() });
    const clearTimeoutFn = vi.fn();
    let scheduledCallback: (() => void) | undefined;
    const setTimeoutFn = vi.fn((cb: () => void) => {
      scheduledCallback = cb;
      return "timer-handle";
    });

    const handle = await startChangeStreamConsumer({
      collectionName: "products",
      watchable,
      cache,
      resumeTokenStore: tokenStore,
      setTimeoutFn,
      clearTimeoutFn,
    });

    stream1.emit("error", { message: "connection reset" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(setTimeoutFn).toHaveBeenCalled(); // reconnect scheduled, not yet fired

    await handle.close();
    expect(stream1.closed).toBe(true);
    expect(clearTimeoutFn).toHaveBeenCalledWith("timer-handle");

    scheduledCallback?.(); // simulates the timer firing after close() already ran
    await new Promise((resolve) => setImmediate(resolve));
    expect(watchable.calls.length).toBe(1); // never reconnected
  });
});
