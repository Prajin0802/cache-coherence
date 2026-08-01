import RedisMock from "ioredis-mock";
import { describe, expect, it } from "vitest";
import { RedisRemoteStore } from "../../src/backends/RedisRemoteStore.js";

describe("RedisRemoteStore", () => {
  it("returns null on a read miss and the stored value on a hit", async () => {
    const store = new RedisRemoteStore(new RedisMock());

    expect(await store.read("k1")).toBeNull();
    await store.write("k1", "value", 60, false);
    expect(await store.read("k1")).toBe("value");
  });

  it("write with onlyIfAbsent=true is a no-op SET NX: first write wins, second is rejected", async () => {
    const store = new RedisRemoteStore(new RedisMock());

    expect(await store.write("k2", "first", 60, true)).toBe(true);
    expect(await store.write("k2", "second", 60, true)).toBe(false);
    expect(await store.read("k2")).toBe("first");
  });

  it("write with onlyIfAbsent=false always overwrites", async () => {
    const store = new RedisRemoteStore(new RedisMock());

    await store.write("k3", "first", 60, false);
    expect(await store.write("k3", "second", 60, false)).toBe(true);
    expect(await store.read("k3")).toBe("second");
  });

  it("remove deletes the key", async () => {
    const store = new RedisRemoteStore(new RedisMock());

    await store.write("k4", "value", 60, false);
    await store.remove("k4");
    expect(await store.read("k4")).toBeNull();
  });

  it("applies the TTL: an expired key reads back as null", async () => {
    const client = new RedisMock();
    const store = new RedisRemoteStore(client);

    await store.write("k5", "value", 1, false);
    await client.pexpire("k5", 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await store.read("k5")).toBeNull();
  });
});
