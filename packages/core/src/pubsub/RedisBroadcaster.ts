import type { Broadcaster } from "../types.js";

/** The subset of ioredis's client surface this broadcaster needs. */
export interface RedisSubscriberLike {
  subscribe(channel: string): Promise<unknown>;
  on(event: "message", listener: (channel: string, payload: string) => void): unknown;
}

export interface RedisPublisherLike {
  publish(channel: string, payload: string): Promise<number>;
}

export interface RedisBroadcasterOptions {
  /** Must be a connection dedicated to subscribing — a subscribed ioredis connection can't issue ordinary commands. */
  subscriber: RedisSubscriberLike;
  /** A separate, ordinary connection used only to publish. */
  publisher: RedisPublisherLike;
}

/**
 * The reference Broadcaster: Redis pub/sub across the two physical
 * connections Redis's client protocol requires (one connection can't both
 * subscribe and run other commands). One `message` listener is shared across
 * every `listen()` call and dispatches by channel, since ioredis fires that
 * event for all subscriptions on the connection, not just the newest one.
 */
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
