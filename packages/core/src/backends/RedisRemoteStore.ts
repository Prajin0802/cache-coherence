import type { RemoteStore } from "../types.js";

/** Narrow on purpose - both ioredis-mock and the real client satisfy this without an adapter. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<"OK" | null>;
  set(key: string, value: string, mode: "EX", seconds: number, nx: "NX"): Promise<"OK" | null>;
  del(key: string): Promise<number>;
}

// The reference RemoteStore - one ioredis connection. NX-by-default maps
// straight onto SET key value EX ttl NX, a single atomic round trip. No
// separate existence check needed here, unlike InMemoryRemoteStore which
// has to fake that atomicity in two steps.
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
