import RedisMock from "ioredis-mock";
import { describe, expect, it } from "vitest";
import { RedisBroadcaster } from "../../src/pubsub/RedisBroadcaster.js";

describe("RedisBroadcaster", () => {
  it("delivers an announced payload to a listener on the same channel", async () => {
    const shared = new RedisMock();
    const subscriber = shared;
    const publisher = new RedisMock(undefined, { data: shared });
    const broadcaster = new RedisBroadcaster({ subscriber, publisher });

    const received: string[] = [];
    await broadcaster.listen("ch1", (payload) => received.push(payload));
    await broadcaster.announce("ch1", "hello");

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toEqual(["hello"]);
  });

  it("does not deliver to a listener on a different channel", async () => {
    const shared = new RedisMock();
    const subscriber = shared;
    const publisher = new RedisMock(undefined, { data: shared });
    const broadcaster = new RedisBroadcaster({ subscriber, publisher });

    const received: string[] = [];
    await broadcaster.listen("ch1", (payload) => received.push(payload));
    await broadcaster.announce("other-channel", "hello");

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toEqual([]);
  });
});
