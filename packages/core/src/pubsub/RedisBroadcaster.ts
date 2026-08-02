import type { Broadcaster } from "../types.js";

/** Just the slice of ioredis's client surface this actually needs. */
export interface RedisSubscriberLike {
  subscribe(channel: string): Promise<unknown>;
  on(event: "message", listener: (channel: string, payload: string) => void): unknown;
}

export interface RedisPublisherLike {
  publish(channel: string, payload: string): Promise<number>;
}

export interface RedisBroadcasterOptions {
  /** Dedicated subscribing connection - once subscribed, ioredis can't run ordinary commands on it. */
  subscriber: RedisSubscriberLike;
  /** Plain connection, publish only. */
  publisher: RedisPublisherLike;
}

// Redis pub/sub, split across the two physical connections the protocol
// forces on you (one connection can't subscribe and run other commands).
// One "message" listener is shared across every listen() call and
// dispatches by channel manually, because ioredis fires that event for
// every subscription on the connection, not just the one you just added.
export class RedisBroadcaster implements Broadcaster {
  private readonly subscriber: RedisSubscriberLike;
  private readonly publisher: RedisPublisherLike;
  private readonly handlers = new Map<string, Set<(payload: string) => void>>();
  private dispatchWired = false;

  constructor(options: RedisBroadcasterOptions) {
    this.subscriber = options.subscriber;
    this.publisher = options.publisher;
  }

  async listen(channel: string, onMessage: (payload: string) => void): Promise<void> {
    if (!this.dispatchWired) {
      this.subscriber.on("message", (msgChannel, payload) => {
        for (const handler of this.handlers.get(msgChannel) ?? []) handler(payload);
      });
      this.dispatchWired = true;
    }

    let channelHandlers = this.handlers.get(channel);
    if (!channelHandlers) {
      channelHandlers = new Set();
      this.handlers.set(channel, channelHandlers);
    }
    channelHandlers.add(onMessage);

    await this.subscriber.subscribe(channel);
  }

  async announce(channel: string, payload: string): Promise<void> {
    await this.publisher.publish(channel, payload);
  }
}
