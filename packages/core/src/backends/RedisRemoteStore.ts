import type { RemoteStore } from "../types.js";

/** The subset of ioredis's client surface this store needs — kept narrow so ioredis-mock and real ioredis both satisfy it. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<"OK" | null>;
  set(key: string, value: string, mode: "EX", seconds: number, nx: "NX"): Promise<"OK" | null>;
  del(key: string): Promise<number>;
}

/**
 * The reference RemoteStore: a single ioredis connection. NX-by-default
 * semantics map directly onto `SET key value EX ttl NX`, one atomic Redis
 * round trip — no separate existence check, unlike InMemoryRemoteStore's
 * necessarily two-step emulation of the same contract.
 */
export class RedisRemoteStore implements RemoteStore {
  constructor(private readonly client: RedisLike) {}

  async read(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async write(key: string, value: string, ttlSeconds: number, onlyIfAbsent: boolean): Promise<boolean> {
    const result = onlyIfAbsent
      ? await this.client.set(key, value, "EX", ttlSeconds, "NX")
      : await this.client.set(key, value, "EX", ttlSeconds);
    return result === "OK";
  }

  async remove(key: string): Promise<void> {
    await this.client.del(key);
  }
}
